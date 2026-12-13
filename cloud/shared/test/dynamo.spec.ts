import { ConditionalCheckFailedException, GetItemCommand, PutItemCommand } from '@aws-sdk/client-dynamodb';
import { describe, expect, it } from 'vitest';
import { DynamoDeviceRegistry, DynamoNonceStore, VERIFIER_LIMITS } from '../src/index.js';

const row = {
    deviceId: { S: 'dev_0123456789' },
    clinicId: { S: 'cln_1' },
    hipId: { S: 'IN2710000123' },
    status: { S: 'active' },
    signingPublicKey: { S: 'key' },
    sealingPublicKey: { S: 'not needed here' }
};

describe('DynamoDeviceRegistry', () => {
    it('reads a device by ID and caches it for 30 seconds', async () => {
        const sent: unknown[] = [];
        let now = 0;
        const registry = new DynamoDeviceRegistry('devices', {
            client: { send: async (command: unknown) => { sent.push(command); return { Item: row }; } } as never,
            nowMs: () => now
        });
        expect(await registry.get('dev_0123456789')).toEqual({
            deviceId: 'dev_0123456789', clinicId: 'cln_1', hipId: 'IN2710000123', status: 'active', signingPublicKey: 'key'
        });
        expect(sent[0]).toBeInstanceOf(GetItemCommand);
        expect((sent[0] as GetItemCommand).input).toEqual({ TableName: 'devices', Key: { deviceId: { S: 'dev_0123456789' } } });
        now = 29_999;
        await registry.get('dev_0123456789');
        expect(sent).toHaveLength(1);
        now = 30_000;
        await registry.get('dev_0123456789');
        expect(sent).toHaveLength(2);
        await registry.get('dev_0123456789', { fresh: true });
        expect(sent).toHaveLength(3);
    });

    it('maps the rotation overlap and rejects incomplete rows', async () => {
        const items = [
            { ...row, previousSigningPublicKey: { S: 'old' }, previousKeyValidUntil: { N: '123' } },
            { ...row, status: { S: 'pending' } },
            undefined
        ];
        const registry = new DynamoDeviceRegistry('devices', { client: { send: async () => ({ Item: items.shift() }) } as never });
        expect(await registry.get('a_device_1')).toMatchObject({ previousSigningPublicKey: 'old', previousKeyValidUntil: 123 });
        expect(await registry.get('a_device_2')).toBeNull();
        expect(await registry.get('a_device_3')).toBeNull();
    });
});

describe('DynamoDeviceRegistry unknown devices', () => {
    const counting = (lookup: (id: string) => unknown) => {
        const reads: string[] = [];
        let now = 0;
        const registry = new DynamoDeviceRegistry('devices', {
            client: {
                send: async (command: GetItemCommand) => {
                    const id = command.input.Key!.deviceId!.S!;
                    reads.push(id);
                    return { Item: lookup(id) };
                }
            } as never,
            nowMs: () => now
        });
        return { registry, reads, at: (ms: number) => { now = ms; } };
    };

    it('caches a miss for 30 seconds, so a repeated unknown ID costs one read', async () => {
        const { registry, reads, at } = counting(() => undefined);
        for (let i = 0; i < 50; i++) expect(await registry.get('dev_unknown_1')).toBeNull();
        expect(reads).toHaveLength(1);
        at(29_999);
        await registry.get('dev_unknown_1');
        expect(reads).toHaveLength(1);
        at(30_000);
        await registry.get('dev_unknown_1');
        expect(reads).toHaveLength(2);
    });

    it('reads again on a fresh lookup, so a device paired a moment ago is found', async () => {
        let paired = false;
        const { registry, reads } = counting(() => (paired ? row : undefined));
        expect(await registry.get('dev_0123456789')).toBeNull();
        paired = true;
        expect(await registry.get('dev_0123456789', { fresh: true })).toMatchObject({ status: 'active' });
        expect(await registry.get('dev_0123456789')).toMatchObject({ status: 'active' });
        expect(reads).toHaveLength(2);
    });

    it('does not let a flood of made-up IDs push known devices out of the cache', async () => {
        const { registry, reads } = counting((id) => (id === 'dev_0123456789' ? row : undefined));
        await registry.get('dev_0123456789');
        for (let i = 0; i < VERIFIER_LIMITS.deviceCacheEntries + 100; i++) await registry.get(`dev_random_${i}`);
        const before = reads.length;
        expect(await registry.get('dev_0123456789')).toMatchObject({ status: 'active' });
        expect(reads).toHaveLength(before);
        // The miss cache stays bounded: the oldest made-up IDs were dropped.
        await registry.get('dev_random_0');
        expect(reads).toHaveLength(before + 1);
        await registry.get(`dev_random_${VERIFIER_LIMITS.deviceCacheEntries + 99}`);
        expect(reads).toHaveLength(before + 1);
    });
});

describe('DynamoNonceStore', () => {
    it('claims a nonce with a conditional put and a TTL in seconds', async () => {
        const sent: PutItemCommand[] = [];
        const store = new DynamoNonceStore('nonces', { client: { send: async (c: PutItemCommand) => { sent.push(c); return {}; } } as never });
        expect(await store.claim('dev#n', 1_792_400_300_500)).toBe(true);
        expect(sent[0]!.input).toEqual({
            TableName: 'nonces',
            Item: { nonceKey: { S: 'dev#n' }, expiresAt: { N: '1792400301' } },
            ConditionExpression: 'attribute_not_exists(nonceKey)'
        });
    });

    it('reports a replay when the condition fails, and rethrows other errors', async () => {
        const conditional = new ConditionalCheckFailedException({ message: 'exists', $metadata: {} });
        const store = new DynamoNonceStore('nonces', { client: { send: async () => { throw conditional; } } as never });
        expect(await store.claim('dev#n', 0)).toBe(false);
        const broken = new DynamoNonceStore('nonces', { client: { send: async () => { throw new Error('throttled'); } } as never });
        await expect(broken.claim('dev#n', 0)).rejects.toThrow('throttled');
    });
});
