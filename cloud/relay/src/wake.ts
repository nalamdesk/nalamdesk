import * as crypto from 'node:crypto';
import { DynamoDBClient, GetItemCommand, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { GetParameterCommand, PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { exportJWK, generateKeyPair, importJWK, SignJWT, type JWK } from 'jose';
import type { WakeLedger, WakePhone, Waker, WakeKey } from './ports.js';

/**
 * Wakes staff phones when mail arrives and no page of the hosted app is open,
 * through the push service of each phone's browser (RFC 8030, with RFC 8292 to
 * say who sends). The push is empty: it says that there is mail, and the phone
 * then fetches and answers it as an open page would.
 */

/** Where browsers have their pushes sent. Nothing else is ever called, whatever a device registers. */
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^([a-z0-9-]+\.)*push\.services\.mozilla\.com$/, /^([a-z0-9-]+\.)*push\.apple\.com$/, /^([a-z0-9-]+\.)+notify\.windows\.com$/];
const APPLE = /\.push\.apple\.com$/;
const MAX_ENDPOINT = 1024;
export const MAX_PHONES = 20;

/** The push service may hold it this long for a phone that is out of reach; ABDM has given up by then. */
const TTL_SECONDS = 120;
const TIMEOUT_MS = 5000;
const TOKEN_SECONDS = 12 * 60 * 60;
/** An open page looks for mail every 30 seconds. */
const OPEN_MS = 75 * 1000;
const NOTED_EVERY_MS = 30 * 1000;

export function readEndpoint(value: unknown): string | null {
    if (typeof value !== 'string' || value.length > MAX_ENDPOINT) return null;
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        return null;
    }
    const plain = url.protocol === 'https:' && !url.port && !url.username && !url.password && !url.hash;
    return plain && PUSH_HOSTS.some((host) => host.test(url.hostname)) ? url.href : null;
}

export const phoneId = (endpoint: string) => crypto.createHash('sha256').update(endpoint).digest('hex').slice(0, 32);

/** The key that pushes are signed with, made by the relay itself the first time and kept as a SecureString. */
export class ParameterStoreWakeKey implements WakeKey {
    private loading: Promise<{ privateKey: CryptoKey; publicKey: string }> | null = null;

    constructor(private readonly name: string, private readonly client: Pick<SSMClient, 'send'> = new SSMClient({})) { }

    load() {
        return this.loading ??= this.read().catch((error) => {
            this.loading = null;
            throw error;
        });
    }

    private async read() {
        const jwk = await this.stored() ?? await this.make();
        const { x, y } = jwk;
        if (!x || !y) throw new Error('wake_key_damaged');
        return {
            privateKey: await importJWK(jwk, 'ES256') as CryptoKey,
            publicKey: Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]).toString('base64url')
        };
    }

    private async stored(): Promise<JWK | null> {
        try {
            const { Parameter } = await this.client.send(new GetParameterCommand({ Name: this.name, WithDecryption: true }));
            return JSON.parse(Parameter?.Value ?? '');
        } catch (error) {
            if ((error as Error).name === 'ParameterNotFound') return null;
            throw error;
        }
    }

    private async make(): Promise<JWK> {
        const { privateKey } = await generateKeyPair('ES256', { extractable: true });
        const jwk = await exportJWK(privateKey);
        try {
            await this.client.send(new PutParameterCommand({
                Name: this.name, Value: JSON.stringify(jwk), Type: 'SecureString', Overwrite: false,
                Description: 'Signs the pushes that wake staff phones. Made by the relay.'
            }));
            return jwk;
        } catch (error) {
            // The other environment was first.
            const first = (error as Error).name === 'ParameterAlreadyExists' ? await this.stored() : null;
            if (!first) throw error;
            return first;
        }
    }
}

/** The phones to wake, kept on the row of the pairing they answer for, and so gone when it is replaced. */
export class DynamoWakeLedger implements WakeLedger {
    private readonly noted = new Map<string, number>();

    constructor(
        private readonly table: string,
        private readonly client: Pick<DynamoDBClient, 'send'> = new DynamoDBClient({}),
        private readonly nowMs: () => number = Date.now
    ) { }

    async phones(deviceId: string): Promise<{ phones: WakePhone[]; openAt: number }> {
        const { Item } = await this.client.send(new GetItemCommand({
            TableName: this.table, Key: { deviceId: { S: deviceId } }, ProjectionExpression: 'wakePhones, pageOpenAt'
        }));
        return {
            phones: Object.entries(Item?.wakePhones?.M ?? {}).map(([id, value]) => ({ id, endpoint: value.S ?? '' })),
            openAt: Number(Item?.pageOpenAt?.N ?? 0)
        };
    }

    async add(deviceId: string, { id, endpoint }: WakePhone): Promise<boolean> {
        const key = { TableName: this.table, Key: { deviceId: { S: deviceId } } };
        await this.client.send(new UpdateItemCommand({
            ...key, UpdateExpression: 'SET wakePhones = if_not_exists(wakePhones, :none)',
            ConditionExpression: 'attribute_exists(deviceId)', ExpressionAttributeValues: { ':none': { M: {} } }
        }));
        try {
            await this.client.send(new UpdateItemCommand({
                ...key, UpdateExpression: 'SET wakePhones.#id = :endpoint',
                ConditionExpression: 'attribute_exists(wakePhones.#id) OR size(wakePhones) < :most',
                ExpressionAttributeNames: { '#id': id }, ExpressionAttributeValues: { ':endpoint': { S: endpoint }, ':most': { N: String(MAX_PHONES) } }
            }));
            return true;
        } catch (error) {
            if ((error as Error).name === 'ConditionalCheckFailedException') return false;
            throw error;
        }
    }

    async remove(deviceId: string, id: string): Promise<void> {
        await this.client.send(new UpdateItemCommand({
            TableName: this.table, Key: { deviceId: { S: deviceId } }, UpdateExpression: 'REMOVE wakePhones.#id',
            ConditionExpression: 'attribute_exists(wakePhones)', ExpressionAttributeNames: { '#id': id }
        })).catch((error: Error) => {
            if (error.name !== 'ConditionalCheckFailedException') throw error;
        });
    }

    async pageOpen(deviceId: string): Promise<void> {
        const now = this.nowMs();
        if (now - (this.noted.get(deviceId) ?? 0) < NOTED_EVERY_MS) return;
        if (this.noted.size > 5000) this.noted.clear();
        this.noted.set(deviceId, now);
        await this.client.send(new UpdateItemCommand({
            TableName: this.table, Key: { deviceId: { S: deviceId } }, UpdateExpression: 'SET pageOpenAt = :now',
            ConditionExpression: 'attribute_exists(wakePhones)', ExpressionAttributeValues: { ':now': { N: String(now) } }
        })).catch((error: Error) => {
            if (error.name !== 'ConditionalCheckFailedException') throw error;
        });
    }
}

export function createWaker(deps: { key: WakeKey; ledger: WakeLedger; contact: string; fetchFn?: typeof fetch; nowMs?: () => number }): Waker {
    const { key, ledger, contact } = deps;
    const fetchFn = deps.fetchFn ?? fetch;
    const nowMs = deps.nowMs ?? Date.now;
    const tokens = new Map<string, { header: string; until: number }>();

    const authorization = async (audience: string): Promise<string> => {
        const kept = tokens.get(audience);
        if (kept && kept.until > nowMs()) return kept.header;
        const { privateKey, publicKey } = await key.load();
        const now = Math.floor(nowMs() / 1000);
        const token = await new SignJWT({ sub: contact }).setProtectedHeader({ typ: 'JWT', alg: 'ES256' })
            .setAudience(audience).setExpirationTime(now + TOKEN_SECONDS).sign(privateKey);
        const header = `vapid t=${token}, k=${publicKey}`;
        tokens.set(audience, { header, until: (now + TOKEN_SECONDS / 2) * 1000 });
        return header;
    };

    const push = async (deviceId: string, { id, endpoint }: WakePhone): Promise<void> => {
        const url = readEndpoint(endpoint);
        const response = url ? await fetchFn(url, {
            method: 'POST', redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS),
            headers: { authorization: await authorization(new URL(url).origin), ttl: String(TTL_SECONDS), urgency: 'high', topic: 'mail', 'content-length': '0' }
        }) : null;
        await response?.body?.cancel();
        // The browser has given that address up.
        if (!response || response.status === 404 || response.status === 410) await ledger.remove(deviceId, id);
        else if (!response.ok) throw new Error(`push_refused_${response.status}`);
    };

    return {
        publicKey: async () => (await key.load()).publicKey,
        async wake(deviceId) {
            const { phones, openAt } = await ledger.phones(deviceId);
            // An iPhone must show a notice for each push, so not while an open page has it in hand.
            const open = nowMs() - openAt < OPEN_MS;
            const due = phones.filter(({ endpoint }) => !(open && APPLE.test(new URL(endpoint).hostname)));
            const results = await Promise.allSettled(due.map((phone) => push(deviceId, phone)));
            const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
            if (failed) throw failed.reason;
        }
    };
}
