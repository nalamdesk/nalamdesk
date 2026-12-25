import { GetItemCommand, type DynamoDBClient } from '@aws-sdk/client-dynamodb';
import type { DeviceRecord, DeviceRegistry, Member } from '@nalamdesk/cloud-shared';

// Billing knows a clinic by a key it already has: the backup folder's upload
// key, or the computer paired for ABDM. There is no separate sign-up.

/** A backup key ID is a SHA-256; a relay device ID never looks like one. */
const BACKUP_KEY = /^[0-9a-f]{64}$/;

export const memberFor = (deviceId: string, clinicId: string): Member => ({ kind: BACKUP_KEY.test(deviceId) ? 'backup' : 'relay', id: clinicId });

/** An approved backup folder's current upload key, read from private backup's table. */
export function backupKeys(tableName: string, client: Pick<DynamoDBClient, 'send'>): DeviceRegistry {
    const get = async (pk: string) =>
        (await client.send(new GetItemCommand({ TableName: tableName, Key: { pk: { S: pk } }, ConsistentRead: true }))).Item;
    return {
        async get(keyId): Promise<DeviceRecord | null> {
            const key = await get(`key#${keyId}`);
            const backupId = key?.['backupId']?.S;
            const publicKey = key?.['publicKey']?.S;
            if (key?.['role']?.S !== 'upload' || !backupId || !publicKey) return null;
            const clinic = await get(`clinic#${backupId}`);
            const current = clinic?.['status']?.S === 'active' && clinic['uploadKeyId']?.S === keyId;
            return { deviceId: keyId, clinicId: backupId, hipId: '', status: current ? 'active' : 'revoked', signingPublicKey: publicKey };
        }
    };
}

export function clinicRegistry(backup: DeviceRegistry, devices: DeviceRegistry): DeviceRegistry {
    return { get: (deviceId, options) => (BACKUP_KEY.test(deviceId) ? backup : devices).get(deviceId, options) };
}
