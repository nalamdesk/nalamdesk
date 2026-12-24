import { DynamoDBClient, GetItemCommand, PutItemCommand, ScanCommand, TransactWriteItemsCommand, UpdateItemCommand, type AttributeValue } from '@aws-sdk/client-dynamodb';
import { BACKUP_LIMITS } from './limits.js';
import type { BackupClinic, BackupKey, BackupStore, ClinicStatus } from './ports.js';

type Client = Pick<DynamoDBClient, 'send'>;
type Item = Record<string, AttributeValue>;

// One table, keyed by `pk`: clinic#<backupId>, key#<keyId>, and expiring
// nonce#... and count#... rows (`ttl`). A clinic waiting for approval and its
// keys expire too.

const S = (value: string) => ({ S: value });
const N = (value: number) => ({ N: String(value) });
const ttl = (ms: number) => N(Math.floor(ms / 1000));

const clinicItem = (clinic: BackupClinic): Item => ({
    pk: S(`clinic#${clinic.backupId}`), backupId: S(clinic.backupId), status: S(clinic.status), clinicName: S(clinic.clinicName),
    phone: S(clinic.phone), createdAt: N(clinic.createdAt), uploadKeyId: S(clinic.uploadKeyId), restoreKeys: N(clinic.restoreKeys),
    ...(clinic.status === 'pending' ? { ttl: ttl(clinic.createdAt + BACKUP_LIMITS.pendingDays * 24 * 60 * 60 * 1000) } : {})
});

const keyItem = (key: BackupKey): Item => ({
    pk: S(`key#${key.keyId}`), backupId: S(key.backupId), role: S(key.role), publicKey: S(key.publicKey), createdAt: N(key.createdAt),
    ...(key.expiresAt ? { ttl: ttl(key.expiresAt) } : {})
});

export function toClinic(item: Item | undefined): BackupClinic | null {
    const status = item?.['status']?.S;
    if (!item?.['backupId']?.S || (status !== 'pending' && status !== 'active' && status !== 'revoked')) return null;
    const optional = (name: 'decidedAt' | 'lastUploadAt' | 'lastUploadBytes') => (item[name]?.N ? { [name]: Number(item[name]!.N) } : {});
    return {
        backupId: item['backupId'].S, status, clinicName: item['clinicName']?.S ?? '', phone: item['phone']?.S ?? '',
        createdAt: Number(item['createdAt']?.N ?? 0), uploadKeyId: item['uploadKeyId']?.S ?? '',
        restoreKeys: Number(item['restoreKeys']?.N ?? 0),
        ...optional('decidedAt'), ...optional('lastUploadAt'), ...optional('lastUploadBytes')
    };
}

const conditionFailed = (error: unknown) =>
    ['ConditionalCheckFailedException', 'TransactionCanceledException'].includes((error as Error)?.name);

export class DynamoBackupStore implements BackupStore {
    constructor(private readonly tableName: string, private readonly client: Client = new DynamoDBClient({}),
        private readonly nowMs: () => number = Date.now) {}

    private async get(pk: string): Promise<Item | undefined> {
        const result = await this.client.send(new GetItemCommand({ TableName: this.tableName, Key: { pk: S(pk) }, ConsistentRead: true }));
        return result.Item;
    }

    async getKey(keyId: string): Promise<BackupKey | null> {
        const item = await this.get(`key#${keyId}`);
        const role = item?.['role']?.S;
        if (!item?.['backupId']?.S || !item['publicKey']?.S || (role !== 'upload' && role !== 'restore')) return null;
        return { keyId, backupId: item['backupId'].S, role, publicKey: item['publicKey'].S, createdAt: Number(item['createdAt']?.N ?? 0) };
    }

    async getClinic(backupId: string) { return toClinic(await this.get(`clinic#${backupId}`)); }

    async createClinic(clinic: BackupClinic, keys: BackupKey[]): Promise<boolean> {
        try {
            await this.client.send(new TransactWriteItemsCommand({ TransactItems: [
                { Put: {
                    TableName: this.tableName, Item: clinicItem(clinic),
                    ConditionExpression: 'attribute_not_exists(pk) OR #s = :pending',
                    ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':pending': S('pending') }
                } },
                ...keys.map((key) => ({ Put: {
                    TableName: this.tableName, Item: keyItem(key),
                    ConditionExpression: 'attribute_not_exists(pk) OR backupId = :b',
                    ExpressionAttributeValues: { ':b': S(clinic.backupId) }
                } }))
            ] }));
            return true;
        } catch (error) {
            if (conditionFailed(error)) return false;
            throw error;
        }
    }

    async setUploadKey(backupId: string, key: BackupKey): Promise<boolean> {
        try {
            await this.client.send(new TransactWriteItemsCommand({ TransactItems: [
                { Put: {
                    TableName: this.tableName, Item: keyItem(key),
                    ConditionExpression: 'attribute_not_exists(pk) OR (backupId = :b AND #r = :r)',
                    ExpressionAttributeNames: { '#r': 'role' }, ExpressionAttributeValues: { ':b': S(backupId), ':r': S('upload') }
                } },
                { Update: {
                    TableName: this.tableName, Key: { pk: S(`clinic#${backupId}`) },
                    UpdateExpression: 'SET uploadKeyId = :k', ConditionExpression: 'attribute_exists(pk)',
                    ExpressionAttributeValues: { ':k': S(key.keyId) }
                } }
            ] }));
            return true;
        } catch (error) {
            if (conditionFailed(error)) return false;
            throw error;
        }
    }

    async addRestoreKey(key: BackupKey, max: number): Promise<boolean> {
        const existing = await this.getKey(key.keyId);
        if (existing) return existing.backupId === key.backupId && existing.role === 'restore';
        try {
            await this.client.send(new TransactWriteItemsCommand({ TransactItems: [
                { Put: { TableName: this.tableName, Item: keyItem(key), ConditionExpression: 'attribute_not_exists(pk)' } },
                { Update: {
                    TableName: this.tableName, Key: { pk: S(`clinic#${key.backupId}`) },
                    UpdateExpression: 'ADD restoreKeys :one', ConditionExpression: 'restoreKeys < :max',
                    ExpressionAttributeValues: { ':one': N(1), ':max': N(max) }
                } }
            ] }));
            return true;
        } catch (error) {
            if (conditionFailed(error)) return false;
            throw error;
        }
    }

    async setStatus(backupId: string, status: ClinicStatus, at: number): Promise<boolean> {
        const approving = status === 'active';
        try {
            await this.client.send(new UpdateItemCommand({
                TableName: this.tableName, Key: { pk: S(`clinic#${backupId}`) },
                UpdateExpression: `SET #s = :s, decidedAt = :at${approving ? ' REMOVE #ttl' : ''}`,
                ConditionExpression: 'attribute_exists(pk)',
                ExpressionAttributeNames: { '#s': 'status', ...(approving ? { '#ttl': 'ttl' } : {}) },
                ExpressionAttributeValues: { ':s': S(status), ':at': N(at) }
            }));
        } catch (error) {
            if (conditionFailed(error)) return false;
            throw error;
        }
        if (approving) await this.keepKeys(backupId);
        return true;
    }

    /** Stops an approved clinic's keys expiring. Run by staff, so a scan is fine. */
    private async keepKeys(backupId: string): Promise<void> {
        let start: Item | undefined;
        do {
            const page = await this.client.send(new ScanCommand({
                TableName: this.tableName, FilterExpression: 'begins_with(pk, :p) AND backupId = :b',
                ExpressionAttributeValues: { ':p': S('key#'), ':b': S(backupId) },
                ...(start ? { ExclusiveStartKey: start } : {})
            }));
            for (const item of page.Items ?? []) {
                await this.client.send(new UpdateItemCommand({
                    TableName: this.tableName, Key: { pk: item['pk']! },
                    UpdateExpression: 'REMOVE #ttl', ExpressionAttributeNames: { '#ttl': 'ttl' }
                }));
            }
            start = page.LastEvaluatedKey;
        } while (start);
    }

    async recordUpload(backupId: string, at: number, bytes: number): Promise<void> {
        await this.client.send(new UpdateItemCommand({
            TableName: this.tableName, Key: { pk: S(`clinic#${backupId}`) },
            UpdateExpression: 'SET lastUploadAt = :at, lastUploadBytes = :b', ExpressionAttributeValues: { ':at': N(at), ':b': N(bytes) }
        }));
    }

    async listClinics(): Promise<BackupClinic[]> {
        const clinics: BackupClinic[] = [];
        let start: Item | undefined;
        do {
            const page = await this.client.send(new ScanCommand({
                TableName: this.tableName, FilterExpression: 'begins_with(pk, :p)', ExpressionAttributeValues: { ':p': S('clinic#') },
                ...(start ? { ExclusiveStartKey: start } : {})
            }));
            for (const item of page.Items ?? []) { const clinic = toClinic(item); if (clinic) clinics.push(clinic); }
            start = page.LastEvaluatedKey;
        } while (start);
        return clinics;
    }

    async useNonce(keyId: string, nonce: string, ttlSeconds: number): Promise<boolean> {
        try {
            await this.client.send(new PutItemCommand({
                TableName: this.tableName,
                Item: { pk: S(`nonce#${keyId}#${nonce}`), ttl: N(Math.floor(this.nowMs() / 1000) + ttlSeconds) },
                ConditionExpression: 'attribute_not_exists(pk)'
            }));
            return true;
        } catch (error) {
            if (conditionFailed(error)) return false;
            throw error;
        }
    }

    async counted(bucket: string): Promise<number> {
        return Number((await this.get(`count#${bucket}`))?.['hits']?.N ?? 0);
    }

    async lock(name: string, ttlSeconds: number): Promise<boolean> {
        const now = Math.floor(this.nowMs() / 1000);
        try {
            await this.client.send(new PutItemCommand({
                TableName: this.tableName, Item: { pk: S(`lock#${name}`), ttl: N(now + ttlSeconds) },
                // TTL removal is lazy, so a lapsed lock may still be there.
                ConditionExpression: 'attribute_not_exists(pk) OR #ttl <= :now',
                ExpressionAttributeNames: { '#ttl': 'ttl' }, ExpressionAttributeValues: { ':now': N(now) }
            }));
            return true;
        } catch (error) {
            if (conditionFailed(error)) return false;
            throw error;
        }
    }

    // Marked as lapsed rather than deleted: the API may not delete anything.
    async unlock(name: string): Promise<void> {
        await this.client.send(new PutItemCommand({ TableName: this.tableName, Item: { pk: S(`lock#${name}`), ttl: N(0) } }));
    }

    async count(bucket: string, ttlSeconds: number): Promise<number> {
        const result = await this.client.send(new UpdateItemCommand({
            TableName: this.tableName, Key: { pk: S(`count#${bucket}`) },
            UpdateExpression: 'ADD hits :one SET #ttl = if_not_exists(#ttl, :ttl)',
            ExpressionAttributeNames: { '#ttl': 'ttl' },
            ExpressionAttributeValues: { ':one': N(1), ':ttl': N(Math.floor(this.nowMs() / 1000) + ttlSeconds) },
            ReturnValues: 'UPDATED_NEW'
        }));
        return Number(result.Attributes?.['hits']?.N ?? 1);
    }
}
