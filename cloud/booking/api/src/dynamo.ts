// DynamoDB adapters for the booking stack's own tables. Table names come from
// the CDK stack (infra/), which also sets TTL on `ttl` and the phone index.
//   clinics:  PK clinicId; `slug#<slug>` rows record which clinic owns a slug
//   slots:    PK clinicId, SK slotId (`YYYY-MM-DDTHH:MM`)
//   bookings: PK ref, GSI `byPhone` on phoneIndex (`clinicId#phoneKey`), TTL `ttl`
//   directory: PK id. GSI `byQueue` (queue, sentAt) holds what waits for review,
//              GSI `byArea` (live, areaKey) the published listings, TTL `ttl`
import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
    DeleteCommand,
    DynamoDBDocumentClient,
    GetCommand,
    PutCommand,
    QueryCommand,
    ScanCommand,
    TransactWriteCommand,
    UpdateCommand
} from '@aws-sdk/lib-dynamodb';
import { isQueued, listingKey } from './directoryKeys.js';
import type { Booking, BookingStore, Clinic, ClinicListing, ClinicStore, Decided, Slot, SlotStore, SlugClaim, DirectoryItem, DirectoryStore, Listing } from './ports.js';
import { slotIdOf } from './validate.js';

export interface BookingTables {
    clinics: string;
    slots: string;
    bookings: string;
}

export function documentClient(region?: string): DynamoDBDocumentClient {
    return DynamoDBDocumentClient.from(new DynamoDBClient(region ? { region } : {}), {
        marshallOptions: { removeUndefinedValues: true }
    });
}

async function conditional(run: () => Promise<unknown>): Promise<boolean> {
    try {
        await run();
        return true;
    } catch (error) {
        if (error instanceof ConditionalCheckFailedException || (error as { name?: string })?.name === 'ConditionalCheckFailedException') return false;
        throw error;
    }
}

const epochSeconds = (ms: number) => Math.ceil(ms / 1000);

export class DynamoClinicStore implements ClinicStore {
    constructor(private readonly db: DynamoDBDocumentClient, private readonly table: string) {}

    async get(clinicId: string) {
        const { Item } = await this.db.send(new GetCommand({ TableName: this.table, Key: { clinicId } }));
        return (Item as Clinic | undefined) ?? null;
    }

    async listListed() {
        const clinics: Clinic[] = [];
        let start: Record<string, unknown> | undefined;
        do {
            const page = await this.db.send(new ScanCommand({
                TableName: this.table,
                FilterExpression: '#listed = :yes',
                ExpressionAttributeNames: { '#listed': 'listed' },
                ExpressionAttributeValues: { ':yes': true },
                ExclusiveStartKey: start
            }));
            clinics.push(...((page.Items ?? []) as Clinic[]));
            start = page.LastEvaluatedKey;
        } while (start);
        return clinics;
    }

    async upsertListing(clinicId: string, listing: ClinicListing, nowMs: number) {
        const { deviceId, sealingPublicKey, ...rest } = listing;
        const values: Record<string, unknown> = { ...rest, deviceId, sealingPublicKey, listed: true, lastSeenAt: nowMs };
        const names: Record<string, string> = { '#online': 'online' };
        const bound: Record<string, unknown> = { ':no': false };
        const sets = Object.entries(values).filter(([, v]) => v !== undefined).map(([key, value], i) => {
            names[`#f${i}`] = key;
            bound[`:v${i}`] = value;
            return `#f${i} = :v${i}`;
        });
        await this.db.send(new UpdateCommand({
            TableName: this.table,
            Key: { clinicId },
            UpdateExpression: `SET ${sets.join(', ')}, #online = if_not_exists(#online, :no)`,
            ExpressionAttributeNames: names,
            ExpressionAttributeValues: bound
        }));
    }

    // A slug is its own row in this table. `#` is not allowed in a clinic ID,
    // and the row has no `listed`, so the directory scan skips it.
    async claimSlug(slug: string, clinicId: string, max: number): Promise<SlugClaim> {
        try {
            await this.db.send(new TransactWriteCommand({
                TransactItems: [
                    {
                        Put: {
                            TableName: this.table,
                            Item: { clinicId: `slug#${slug}`, owner: clinicId },
                            ConditionExpression: 'attribute_not_exists(clinicId) OR #owner = :me',
                            ExpressionAttributeNames: { '#owner': 'owner' },
                            ExpressionAttributeValues: { ':me': clinicId }
                        }
                    },
                    {
                        Update: {
                            TableName: this.table,
                            Key: { clinicId },
                            UpdateExpression: 'SET #slugs = list_append(if_not_exists(#slugs, :none), :added)',
                            ConditionExpression: 'attribute_not_exists(#slugs) OR (size(#slugs) < :max AND NOT contains(#slugs, :slug))',
                            ExpressionAttributeNames: { '#slugs': 'slugs' },
                            ExpressionAttributeValues: { ':none': [], ':added': [slug], ':slug': slug, ':max': max }
                        }
                    }
                ]
            }));
            return 'claimed';
        } catch (error) {
            // One reason per item, in the order written above.
            const [owned, listed] = (error as { CancellationReasons?: { Code?: string }[] }).CancellationReasons ?? [];
            if (owned?.Code === 'ConditionalCheckFailed') return 'taken';
            if (listed?.Code !== 'ConditionalCheckFailed') throw error;
            return (await this.get(clinicId))?.slugs?.includes(slug) ? 'claimed' : 'limit';
        }
    }

    async slugOwner(slug: string) {
        const { Item } = await this.db.send(new GetCommand({ TableName: this.table, Key: { clinicId: `slug#${slug}` } }));
        return (Item?.owner as string | undefined) ?? null;
    }

    async unlist(clinicId: string, nowMs: number) {
        await conditional(() => this.db.send(new UpdateCommand({
            TableName: this.table,
            Key: { clinicId },
            UpdateExpression: 'SET listed = :no, lastSeenAt = :now',
            ConditionExpression: 'attribute_exists(clinicId)',
            ExpressionAttributeValues: { ':no': false, ':now': nowMs }
        })));
    }

    async touch(clinicId: string, nowMs: number) {
        await conditional(() => this.db.send(new UpdateCommand({
            TableName: this.table,
            Key: { clinicId },
            UpdateExpression: 'SET lastSeenAt = :now',
            ConditionExpression: 'attribute_exists(clinicId) AND lastSeenAt < :now',
            ExpressionAttributeValues: { ':now': nowMs }
        })));
    }

    async setPresence(clinicId: string, online: boolean, atMs: number) {
        await conditional(() => this.db.send(new UpdateCommand({
            TableName: this.table,
            Key: { clinicId },
            UpdateExpression: 'SET online = :online, lastSeenAt = :at',
            ConditionExpression: 'attribute_exists(clinicId) AND lastSeenAt <= :at',
            ExpressionAttributeValues: { ':online': online, ':at': atMs }
        })));
    }
}

export class DynamoSlotStore implements SlotStore {
    constructor(private readonly db: DynamoDBDocumentClient, private readonly table: string) {}

    async get(clinicId: string, slotId: string) {
        const { Item } = await this.db.send(new GetCommand({ TableName: this.table, Key: { clinicId, slotId } }));
        return (Item as Slot | undefined) ?? null;
    }

    async listBetween(clinicId: string, fromDate: string, toDate: string) {
        const slots: Slot[] = [];
        let start: Record<string, unknown> | undefined;
        do {
            const page = await this.db.send(new QueryCommand({
                TableName: this.table,
                KeyConditionExpression: 'clinicId = :c AND slotId BETWEEN :from AND :to',
                ExpressionAttributeValues: { ':c': clinicId, ':from': `${fromDate}T`, ':to': `${toDate}T~` },
                ExclusiveStartKey: start
            }));
            slots.push(...((page.Items ?? []) as Slot[]));
            start = page.LastEvaluatedKey;
        } while (start);
        return slots;
    }

    async publish(clinicId: string, dates: string[], slots: { date: string; time: string }[], nowMs: number) {
        const wanted = new Set(slots.map((s) => slotIdOf(s.date, s.time)));
        const existing = (await Promise.all(dates.map((d) => this.listBetween(clinicId, d, d)))).flat();
        const stale = existing.filter((row) => !wanted.has(row.slotId));
        const have = new Set(existing.map((row) => row.slotId));
        // Each delete and put is conditional, so a booking that lands mid-publish keeps its slot.
        await Promise.all(stale.map((row) => conditional(() => this.db.send(new DeleteCommand({
            TableName: this.table,
            Key: { clinicId, slotId: row.slotId },
            ConditionExpression: '#s = :available OR (#s = :held AND heldUntil <= :now)',
            ExpressionAttributeNames: { '#s': 'state' },
            ExpressionAttributeValues: { ':available': 'available', ':held': 'held', ':now': nowMs }
        })))));
        await Promise.all(slots.filter((s) => !have.has(slotIdOf(s.date, s.time))).map((s) => conditional(() => this.db.send(new PutCommand({
            TableName: this.table,
            Item: { clinicId, slotId: slotIdOf(s.date, s.time), date: s.date, time: s.time, state: 'available' },
            ConditionExpression: 'attribute_not_exists(slotId)'
        })))));
    }

    hold(clinicId: string, slotId: string, ref: string, untilMs: number, nowMs: number) {
        return conditional(() => this.db.send(new UpdateCommand({
            TableName: this.table,
            Key: { clinicId, slotId },
            UpdateExpression: 'SET #s = :held, #ref = :ref, heldUntil = :until',
            ConditionExpression: 'attribute_exists(slotId) AND (#s = :available OR (#s = :held AND heldUntil <= :now))',
            ExpressionAttributeNames: { '#s': 'state', '#ref': 'ref' },
            ExpressionAttributeValues: { ':held': 'held', ':available': 'available', ':ref': ref, ':until': untilMs, ':now': nowMs }
        })));
    }

    book(clinicId: string, slotId: string, ref: string) {
        return conditional(() => this.db.send(new UpdateCommand({
            TableName: this.table,
            Key: { clinicId, slotId },
            UpdateExpression: 'SET #s = :booked REMOVE heldUntil',
            ConditionExpression: '#s = :held AND #ref = :ref',
            ExpressionAttributeNames: { '#s': 'state', '#ref': 'ref' },
            ExpressionAttributeValues: { ':booked': 'booked', ':held': 'held', ':ref': ref }
        })));
    }

    release(clinicId: string, slotId: string, ref: string) {
        return conditional(() => this.db.send(new UpdateCommand({
            TableName: this.table,
            Key: { clinicId, slotId },
            UpdateExpression: 'SET #s = :available REMOVE #ref, heldUntil',
            ConditionExpression: '#s IN (:held, :booked) AND #ref = :ref',
            ExpressionAttributeNames: { '#s': 'state', '#ref': 'ref' },
            ExpressionAttributeValues: { ':available': 'available', ':held': 'held', ':booked': 'booked', ':ref': ref }
        })));
    }
}

export class DynamoBookingStore implements BookingStore {
    constructor(private readonly db: DynamoDBDocumentClient, private readonly table: string) {}

    create(booking: Booking) {
        return conditional(() => this.db.send(new PutCommand({
            TableName: this.table,
            Item: { ...booking, phoneIndex: `${booking.clinicId}#${booking.phoneKey}`, ttl: epochSeconds(booking.expiresAt) },
            ConditionExpression: 'attribute_not_exists(#ref)',
            ExpressionAttributeNames: { '#ref': 'ref' }
        })));
    }

    async get(ref: string) {
        const { Item } = await this.db.send(new GetCommand({ TableName: this.table, Key: { ref } }));
        if (!Item) return null;
        const { phoneIndex: _phoneIndex, ttl: _ttl, ...booking } = Item;
        return booking as Booking;
    }

    async delete(ref: string) {
        await this.db.send(new DeleteCommand({ TableName: this.table, Key: { ref } }));
    }

    async countOpen(clinicId: string, phoneKey: string, nowMs: number) {
        const { Count } = await this.db.send(new QueryCommand({
            TableName: this.table,
            IndexName: 'byPhone',
            KeyConditionExpression: 'phoneIndex = :p',
            FilterExpression: '#s = :requested AND expiresAt > :now',
            ExpressionAttributeNames: { '#s': 'status' },
            ExpressionAttributeValues: { ':p': `${clinicId}#${phoneKey}`, ':requested': 'requested', ':now': nowMs },
            Select: 'COUNT'
        }));
        return Count ?? 0;
    }

    cancel(ref: string, outcome: Pick<Decided, 'decidedAt' | 'expiresAt'>) {
        return conditional(() => this.db.send(new UpdateCommand({
            TableName: this.table,
            Key: { ref },
            UpdateExpression: 'SET #s = :cancelled, decidedAt = :decided, expiresAt = :expires, #ttl = :ttl REMOVE phoneIndex, phoneKey',
            ConditionExpression: '#s IN (:requested, :accepted)',
            ExpressionAttributeNames: { '#s': 'status', '#ttl': 'ttl' },
            ExpressionAttributeValues: {
                ':cancelled': 'cancelled', ':requested': 'requested', ':accepted': 'accepted',
                ':decided': outcome.decidedAt, ':expires': outcome.expiresAt, ':ttl': epochSeconds(outcome.expiresAt)
            }
        })));
    }

    takeCancelTry(ref: string, max: number) {
        return conditional(() => this.db.send(new UpdateCommand({
            TableName: this.table,
            Key: { ref },
            UpdateExpression: 'ADD cancelTries :one',
            ConditionExpression: 'attribute_exists(#ref) AND (attribute_not_exists(cancelTries) OR cancelTries < :max)',
            ExpressionAttributeNames: { '#ref': 'ref' },
            ExpressionAttributeValues: { ':one': 1, ':max': max }
        })));
    }

    decide(ref: string, status: 'accepted' | 'declined', outcome: Decided) {
        // A decided request no longer counts toward the phone limit, so it
        // leaves the phone index. A confirmed visit keeps the phone key, which
        // cancelling it asks for.
        const names: Record<string, string> = { '#s': 'status', '#ttl': 'ttl' };
        const values: Record<string, unknown> = {
            ':status': status,
            ':requested': 'requested',
            ':decided': outcome.decidedAt,
            ':expires': outcome.expiresAt,
            ':ttl': epochSeconds(outcome.expiresAt)
        };
        let set = 'SET #s = :status, decidedAt = :decided, expiresAt = :expires, #ttl = :ttl';
        if (outcome.visit) {
            set += ', visit = :visit';
            values[':visit'] = outcome.visit;
        }
        return conditional(() => this.db.send(new UpdateCommand({
            TableName: this.table,
            Key: { ref },
            UpdateExpression: `${set} REMOVE ${status === 'accepted' ? 'phoneIndex' : 'phoneIndex, phoneKey'}`,
            ConditionExpression: '#s = :requested',
            ExpressionAttributeNames: names,
            ExpressionAttributeValues: values
        })));
    }
}

/** The keys the two indexes add to a stored item; taken off again when it is read. */
const bare = (item: Record<string, unknown>) => {
    const { queue: _queue, live: _live, areaKey: _areaKey, ...rest } = item;
    return rest as unknown as DirectoryItem;
};

export class DynamoDirectoryStore implements DirectoryStore {
    constructor(private readonly db: DynamoDBDocumentClient, private readonly table: string) {}

    async get(id: string) {
        const { Item } = await this.db.send(new GetCommand({ TableName: this.table, Key: { id } }));
        return Item ? bare(Item) : null;
    }

    async put(item: DirectoryItem) {
        const live = item.kind === 'listing' && item.status === 'published';
        await this.db.send(new PutCommand({
            TableName: this.table,
            Item: { ...item, ...(isQueued(item) ? { queue: 'new' } : {}), ...(live ? { live: 'IN', areaKey: listingKey(item) } : {}) }
        }));
    }

    async delete(id: string) {
        await this.db.send(new DeleteCommand({ TableName: this.table, Key: { id } }));
    }

    private async page(index: string, hash: string, value: string, prefix: string, limit: number) {
        const items: DirectoryItem[] = [];
        let start: Record<string, unknown> | undefined;
        do {
            const page = await this.db.send(new QueryCommand({
                TableName: this.table,
                IndexName: index,
                KeyConditionExpression: prefix ? '#h = :h AND begins_with(areaKey, :p)' : '#h = :h',
                ExpressionAttributeNames: { '#h': hash },
                ExpressionAttributeValues: { ':h': value, ...(prefix ? { ':p': prefix } : {}) },
                Limit: limit - items.length,
                ExclusiveStartKey: start
            }));
            items.push(...(page.Items ?? []).map(bare));
            start = page.LastEvaluatedKey;
        } while (start && items.length < limit);
        return items;
    }

    queue(limit: number) {
        return this.page('byQueue', 'queue', 'new', '', limit);
    }

    async published(prefix: string, limit: number) {
        return (await this.page('byArea', 'live', 'IN', prefix, limit)) as Listing[];
    }

    count(key: string, max: number, expiresAt: number) {
        return conditional(() => this.db.send(new UpdateCommand({
            TableName: this.table,
            Key: { id: key },
            UpdateExpression: 'ADD used :one SET #ttl = :ttl',
            ConditionExpression: 'attribute_not_exists(used) OR used < :max',
            ExpressionAttributeNames: { '#ttl': 'ttl' },
            ExpressionAttributeValues: { ':one': 1, ':max': max, ':ttl': epochSeconds(expiresAt) }
        })));
    }
}
