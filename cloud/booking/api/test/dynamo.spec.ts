import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { describe, expect, it } from 'vitest';
import { DynamoAccountStore, DynamoBookingStore, DynamoClinicStore, DynamoDirectoryStore, DynamoSlotStore } from '../src/dynamo.js';

function fakeClient(respond: (name: string, input: Record<string, any>) => unknown) {
    const sent: { name: string; input: Record<string, any> }[] = [];
    const client = {
        send: async (command: { constructor: { name: string }; input: Record<string, any> }) => {
            sent.push({ name: command.constructor.name, input: command.input });
            return respond(command.constructor.name, command.input);
        }
    } as unknown as DynamoDBDocumentClient;
    return { client, sent };
}

const conditionFailed = () => {
    throw new ConditionalCheckFailedException({ message: 'no', $metadata: {} });
};

describe('DynamoDB adapters', () => {
    it('signs an identity in to its own account, and removes both together', async () => {
        const first = fakeClient(() => ({}));
        expect(await new DynamoAccountStore(first.client, 'accounts').signIn('who', 'new-id', 5)).toBe('new-id');
        expect(first.sent.map((c) => c.name)).toEqual(['TransactWriteCommand']);
        expect(first.sent[0]!.input.TransactItems.map((i: any) => i.Put.Item)).toEqual([
            { pk: 'login#who', sk: 'login', accountId: 'new-id' },
            { pk: 'acct#new-id', sk: 'account', createdAt: 5, logins: new Set(['who']) }
        ]);

        const taken = () => { throw Object.assign(new Error('no'), { name: 'TransactionCanceledException' }); };
        const again = fakeClient((name) => (name === 'TransactWriteCommand' ? taken() : { Item: { accountId: 'old-id' } }));
        expect(await new DynamoAccountStore(again.client, 'accounts').signIn('who', 'new-id', 5)).toBe('old-id');
        expect(again.sent.map((c) => c.name)).toEqual(['TransactWriteCommand', 'GetCommand', 'GetCommand']);

        // An identity left pointing at a deleted account is dropped, never revived.
        let tries = 0;
        const stale = fakeClient((name, input) => {
            if (name === 'TransactWriteCommand') return tries++ ? {} : taken();
            if (name === 'GetCommand') return input.Key.sk === 'login' ? { Item: { accountId: 'gone-id' } } : {};
            return {};
        });
        expect(await new DynamoAccountStore(stale.client, 'accounts').signIn('who', 'new-id', 5)).toBe('new-id');
        expect(stale.sent.map((c) => c.name)).toEqual(['TransactWriteCommand', 'GetCommand', 'GetCommand', 'DeleteCommand', 'TransactWriteCommand']);

        const gone = fakeClient((name) => (name === 'GetCommand' ? { Item: { logins: new Set(['who']) } } : name === 'QueryCommand' ? { Items: [{ sk: 'visit#R' }] } : {}));
        await new DynamoAccountStore(gone.client, 'accounts').deleteAccount('old-id');
        expect(gone.sent.filter((c) => c.name === 'DeleteCommand').map((c) => c.input.Key)).toEqual([
            { pk: 'login#who', sk: 'login' }, { pk: 'acct#old-id', sk: 'account' }, { pk: 'acct#old-id', sk: 'visit#R' }
        ]);
    });

    it('links a booking to an account only if nobody else has in the meantime', async () => {
        const { client, sent } = fakeClient(() => ({}));
        const bookings = new DynamoBookingStore(client, 'bookings');
        expect(await bookings.link('R', 'a2', undefined)).toBe(true);
        expect(sent[0]!.input.ConditionExpression).toContain('attribute_not_exists(accountId)');
        await bookings.link('R', 'a2', 'a1');
        expect(sent[1]!.input).toMatchObject({ ExpressionAttributeValues: { ':from': 'a1' } });
        expect(await new DynamoBookingStore(fakeClient(conditionFailed).client, 'bookings').link('R', 'a2', undefined)).toBe(false);
    });

    it('holds a slot with a conditional update and reports a lost race as false', async () => {
        const { client, sent } = fakeClient(() => ({}));
        const slots = new DynamoSlotStore(client, 'slots');
        expect(await slots.hold('c1', '2026-10-20T10:00', 'REF000000001', 2000, 1000)).toBe(true);
        const update = sent[0]!.input;
        expect(update.ConditionExpression).toBe('attribute_exists(slotId) AND (#s = :available OR (#s = :held AND heldUntil <= :now))');
        expect(update.ExpressionAttributeValues).toMatchObject({ ':ref': 'REF000000001', ':until': 2000, ':now': 1000 });

        const lost = new DynamoSlotStore(fakeClient(conditionFailed).client, 'slots');
        expect(await lost.hold('c1', '2026-10-20T10:00', 'REF000000002', 2000, 1000)).toBe(false);
    });

    it('replaces a directory item whole, so publishing takes it off the review queue', async () => {
        const { client, sent } = fakeClient(() => ({}));
        const listing = { id: 'l1', kind: 'listing' as const, status: 'new' as const, name: 'A', specialty: 'B', address: 'C', phone: '1', pin: '', state: 33, district: 569, claimed: false, sentAt: 1 };
        const store = new DynamoDirectoryStore(client, 'directory');
        await store.put(listing);
        await store.put({ ...listing, status: 'published' });
        expect(sent.map((c) => c.name)).toEqual(['PutCommand', 'PutCommand']);
        expect(sent[0]!.input.Item).toMatchObject({ queue: 'new' });
        expect(sent[0]!.input.Item).not.toHaveProperty('live');
        expect(sent[1]!.input.Item).toMatchObject({ live: 'IN', areaKey: '33#569#a#l1' });
        expect(sent[1]!.input.Item).not.toHaveProperty('queue');
    });

    it('rethrows errors that are not a failed condition', async () => {
        const slots = new DynamoSlotStore(fakeClient(() => { throw new Error('throttled'); }).client, 'slots');
        await expect(slots.book('c1', 's', 'r')).rejects.toThrow('throttled');
    });

    it('writes bookings with the phone index and a TTL in seconds, and never overwrites one', async () => {
        const { client, sent } = fakeClient(() => ({}));
        const bookings = new DynamoBookingStore(client, 'bookings');
        await bookings.create({ ref: 'R', clinicId: 'c1', slotId: null, status: 'requested', phoneKey: 'k', createdAt: 1, expiresAt: 172_800_500 });
        expect(sent[0]!.input.Item).toMatchObject({ phoneIndex: 'c1#k', ttl: 172_801 });
        expect(sent[0]!.input.ConditionExpression).toBe('attribute_not_exists(#ref)');
    });

    it('counts open requests on the phone index', async () => {
        const { client, sent } = fakeClient(() => ({ Count: 2 }));
        expect(await new DynamoBookingStore(client, 'bookings').countOpen('c1', 'k', 5)).toBe(2);
        expect(sent[0]!.input).toMatchObject({ IndexName: 'byPhone', Select: 'COUNT', ExpressionAttributeValues: { ':p': 'c1#k', ':now': 5 } });
    });

    it('lists a clinic\'s slots by date range on the sort key', async () => {
        const { client, sent } = fakeClient(() => ({ Items: [{ slotId: '2026-10-20T10:00' }] }));
        const list = await new DynamoSlotStore(client, 'slots').listBetween('c1', '2026-10-20', '2026-10-21');
        expect(list).toHaveLength(1);
        expect(sent[0]!.input.ExpressionAttributeValues).toEqual({ ':c': 'c1', ':from': '2026-10-20T', ':to': '2026-10-21T~' });
    });

    it('claims a slug and counts it against the clinic in one transaction', async () => {
        const { client, sent } = fakeClient(() => ({}));
        expect(await new DynamoClinicStore(client, 'clinics').claimSlug('arogya', 'c1', 5)).toBe('claimed');
        expect(sent[0]!.name).toBe('TransactWriteCommand');
        expect(sent[0]!.input.TransactItems).toMatchObject([
            { Put: { Item: { clinicId: 'slug#arogya', owner: 'c1' }, ConditionExpression: 'attribute_not_exists(clinicId) OR #owner = :me' } },
            { Update: { Key: { clinicId: 'c1' }, ExpressionAttributeValues: { ':added': ['arogya'], ':max': 5 } } }
        ]);
    });

    it('tells a taken slug from a clinic that has too many', async () => {
        const cancelled = (codes: string[], stored: string[] = []) => new DynamoClinicStore(fakeClient((name) => {
            if (name === 'GetCommand') return { Item: { clinicId: 'c1', slugs: stored } };
            throw Object.assign(new Error('cancelled'), { CancellationReasons: codes.map((Code) => ({ Code })) });
        }).client, 'clinics').claimSlug('arogya', 'c1', 5);
        expect(await cancelled(['ConditionalCheckFailed', 'None'])).toBe('taken');
        expect(await cancelled(['None', 'ConditionalCheckFailed'])).toBe('limit');
        // The same listing sent twice at once.
        expect(await cancelled(['None', 'ConditionalCheckFailed'], ['arogya'])).toBe('claimed');
        await expect(cancelled(['TransactionConflict', 'None'])).rejects.toThrow('cancelled');
    });

    it('writes only the listing fields it was given', async () => {
        const { client, sent } = fakeClient(() => ({}));
        await new DynamoClinicStore(client, 'clinics').upsertListing('c1', {
            name: 'A', city: 'B', specialty: 'C', sealingPublicKey: 'k', deviceId: 'd', phone: '', doctor: undefined
        }, 5);
        const { ExpressionAttributeNames: names, UpdateExpression: update } = sent[0]!.input;
        expect(Object.values(names)).toEqual(expect.arrayContaining(['name', 'city', 'phone', 'listed', 'lastSeenAt', 'online']));
        expect(Object.values(names)).not.toContain('doctor');
        expect(update).toContain('#online = if_not_exists(#online, :no)');
    });

    it('records the visit with a decision and moves the TTL with it', async () => {
        const { client, sent } = fakeClient(() => ({}));
        await new DynamoBookingStore(client, 'bookings').decide('R', 'accepted', { decidedAt: 1, expiresAt: 5000, visit: { date: '2026-10-20', time: '10:00' } });
        expect(sent[0]!.input.UpdateExpression).toBe('SET #s = :status, decidedAt = :decided, expiresAt = :expires, #ttl = :ttl, visit = :visit REMOVE phoneIndex');
        expect(sent[0]!.input.ExpressionAttributeValues).toMatchObject({ ':expires': 5000, ':ttl': 5 });
        await new DynamoBookingStore(client, 'bookings').decide('R', 'declined', { decidedAt: 1, expiresAt: 5000 });
        expect(sent[1]!.input.UpdateExpression).toBe('SET #s = :status, decidedAt = :decided, expiresAt = :expires, #ttl = :ttl REMOVE phoneIndex, phoneKey');
        await new DynamoBookingStore(client, 'bookings').takeCancelTry('R', 10);
        expect(sent[2]!.input).toMatchObject({ UpdateExpression: 'ADD cancelTries :one', ExpressionAttributeValues: { ':one': 1, ':max': 10 } });
    });
});
