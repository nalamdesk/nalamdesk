import * as crypto from 'node:crypto';
import { DynamoDBClient, GetItemCommand, TransactWriteItemsCommand, type AttributeValue, type TransactWriteItem } from '@aws-sdk/client-dynamodb';
import { isBillingPeriod, isPlanId, quotasFor, type AccountStatus, type PlanId, type Quotas, type Subscription } from './plans.js';

// The Core accounts table (#403), keyed by `pk`:
//   account#<accountId>          the subscription and the members it covers
//   member#<kind>#<id>           which account a clinic or backup folder belongs to
//   audit#<accountId>#<time>#..  who changed what; never expires
// It holds cloud IDs, plan names and dates. Never anything clinical, and
// never a recovery code.

/** What an account can cover: a paired clinic (relay) or a backup folder. */
export type MemberKind = 'relay' | 'backup';

export interface Member {
    kind: MemberKind;
    id: string;
}

export interface Account extends Subscription {
    accountId: string;
    members: Member[];
    version: number;
    updatedAt: number;
}

type Client = Pick<DynamoDBClient, 'send'>;
type Item = Record<string, AttributeValue>;

const S = (value: string) => ({ S: value });
const N = (value: number) => ({ N: String(value) });
const memberKey = (member: Member) => `member#${member.kind}#${member.id}`;
const STATUSES: AccountStatus[] = ['active', 'trialing', 'past_due', 'cancelled'];

function toAccount(item: Item | undefined): Account | null {
    const accountId = item?.['accountId']?.S;
    const plan = item?.['plan']?.S;
    const status = item?.['status']?.S as AccountStatus | undefined;
    if (!item || !accountId || !isPlanId(plan) || !status || !STATUSES.includes(status)) return null;
    const next = item['next']?.M;
    const nextPlan = next?.['plan']?.S;
    const period = item['period']?.S;
    const nextPeriod = next?.['period']?.S;
    return {
        accountId, plan, status,
        source: item['source']?.S === 'payment' || item['source']?.S === 'prepaid' ? item['source'].S : 'manual',
        members: (item['members']?.L ?? []).flatMap((value) => {
            const kind = value.M?.['kind']?.S;
            const id = value.M?.['id']?.S;
            return (kind === 'relay' || kind === 'backup') && id ? [{ kind, id }] : [];
        }),
        version: Number(item['version']?.N ?? 0),
        updatedAt: Number(item['updatedAt']?.N ?? 0),
        ...(item['periodEnd']?.N ? { periodEnd: Number(item['periodEnd'].N) } : {}),
        ...(item['graceUntil']?.N ? { graceUntil: Number(item['graceUntil'].N) } : {}),
        ...(isBillingPeriod(period) ? { period } : {}),
        ...(isPlanId(nextPlan) && next?.['at']?.N
            ? { next: { plan: nextPlan, at: Number(next['at'].N), ...(isBillingPeriod(nextPeriod) ? { period: nextPeriod } : {}) } }
            : {})
    };
}

function accountItem(account: Account): Item {
    const { next, periodEnd, graceUntil, period } = account;
    return {
        pk: S(`account#${account.accountId}`),
        accountId: S(account.accountId),
        plan: S(account.plan),
        status: S(account.status),
        source: S(account.source),
        members: { L: account.members.map((member) => ({ M: { kind: S(member.kind), id: S(member.id) } })) },
        version: N(account.version),
        updatedAt: N(account.updatedAt),
        ...(periodEnd !== undefined ? { periodEnd: N(periodEnd) } : {}),
        ...(graceUntil !== undefined ? { graceUntil: N(graceUntil) } : {}),
        ...(period ? { period: S(period) } : {}),
        ...(next ? { next: { M: { plan: S(next.plan), at: N(next.at), ...(next.period ? { period: S(next.period) } : {}) } } } : {})
    };
}

export class PlanStore {
    constructor(private readonly tableName: string, private readonly client: Client = new DynamoDBClient({}),
        private readonly nowMs: () => number = Date.now) {}

    private async get(pk: string): Promise<Item | undefined> {
        const result = await this.client.send(new GetItemCommand({ TableName: this.tableName, Key: { pk: S(pk) }, ConsistentRead: true }));
        return result.Item;
    }

    async account(accountId: string): Promise<Account | null> {
        return toAccount(await this.get(`account#${accountId}`));
    }

    async accountFor(member: Member): Promise<Account | null> {
        const accountId = (await this.get(memberKey(member)))?.['accountId']?.S;
        return accountId ? this.account(accountId) : null;
    }

    /**
     * Sets a member's subscription, making an account for it first if it has
     * none. A change that depends on the current one is given as a function of
     * it, so it fails if the account moves meanwhile. The change and its audit
     * row are written together, with any `extra` writes, so a payment and the
     * plan it buys land or fail as one.
     */
    async setSubscription(member: Member, change: Subscription | ((current: Account | null) => Subscription), actor: string,
        extra: TransactWriteItem[] = []): Promise<Account> {
        const before = await this.accountFor(member);
        const subscription = typeof change === 'function' ? change(before) : change;
        const account: Account = {
            plan: subscription.plan, status: subscription.status, source: subscription.source,
            periodEnd: subscription.periodEnd, graceUntil: subscription.graceUntil, period: subscription.period, next: subscription.next,
            accountId: before?.accountId ?? `acc_${crypto.randomBytes(10).toString('hex')}`,
            members: before?.members ?? [member],
            version: (before?.version ?? 0) + 1,
            updatedAt: this.nowMs()
        };
        await this.write(account, before, actor, 'set', [...(before ? [] : [this.claim(member, account.accountId)]), ...extra]);
        return account;
    }

    /** Adds a member to an account, so one subscription and its quotas cover both. */
    async link(accountId: string, member: Member, actor: string): Promise<Account> {
        const before = await this.account(accountId);
        if (!before) throw new Error(`There is no account ${accountId}.`);
        const current = await this.accountFor(member);
        if (current?.accountId === accountId) return before;
        if (current) throw new Error(`${member.kind} ${member.id} already belongs to ${current.accountId}.`);
        const account: Account = { ...before, members: [...before.members, member], version: before.version + 1, updatedAt: this.nowMs() };
        await this.write(account, before, actor, `link ${member.kind} ${member.id}`, [this.claim(member, accountId)]);
        return account;
    }

    private claim(member: Member, accountId: string): TransactWriteItem {
        return { Put: {
            TableName: this.tableName, Item: { pk: S(memberKey(member)), accountId: S(accountId) },
            ConditionExpression: 'attribute_not_exists(pk)'
        } };
    }

    private async write(account: Account, before: Account | null, actor: string, action: string, extra: TransactWriteItem[]): Promise<void> {
        const describe = (value: Account) => JSON.stringify({
            plan: value.plan, status: value.status, source: value.source,
            periodEnd: value.periodEnd, graceUntil: value.graceUntil, period: value.period, next: value.next
        });
        await this.client.send(new TransactWriteItemsCommand({ TransactItems: [
            { Put: {
                TableName: this.tableName, Item: accountItem(account),
                // Two changes at once: the second fails rather than undoing the first.
                ...(before
                    ? { ConditionExpression: '#v = :v', ExpressionAttributeNames: { '#v': 'version' }, ExpressionAttributeValues: { ':v': N(before.version) } }
                    : { ConditionExpression: 'attribute_not_exists(pk)' })
            } },
            { Put: {
                TableName: this.tableName,
                Item: {
                    pk: S(`audit#${account.accountId}#${String(account.updatedAt).padStart(15, '0')}#${account.version}`),
                    accountId: S(account.accountId), at: N(account.updatedAt), actor: S(actor), action: S(action),
                    after: S(describe(account)), ...(before ? { before: S(describe(before)) } : {})
                }
            } },
            ...extra
        ] }));
    }
}

export interface Entitlement {
    quotas: Quotas;
    /** The account, or the member itself without one: what a lock is taken on. */
    scope: string;
    /**
     * Every member of the same kind, this one included. Usage is counted per
     * member and added up over these, so joining an account never resets it.
     */
    peers: string[];
}

export interface Entitlements {
    for(member: Member): Promise<Entitlement>;
    /** What a clinic gets when its account cannot be read. */
    fallback(member: Member): Entitlement;
}

const CACHE_MS = 30 * 1000;

/** Resolves a member's quotas, cached briefly: a change reaches every environment within 30 seconds. */
export function createEntitlements(store: Pick<PlanStore, 'accountFor'>, floor: PlanId, nowMs: () => number = Date.now): Entitlements {
    const cache = new Map<string, { account: Account | null; at: number }>();
    const entitlement = (member: Member, account: Account | null): Entitlement => ({
        quotas: quotasFor(account, floor, nowMs()),
        scope: account?.accountId ?? member.id,
        peers: account ? account.members.filter((peer) => peer.kind === member.kind).map((peer) => peer.id) : [member.id]
    });
    return {
        async for(member) {
            const key = memberKey(member);
            let hit = cache.get(key);
            if (!hit || nowMs() - hit.at >= CACHE_MS) {
                hit = { account: await store.accountFor(member), at: nowMs() };
                if (cache.size > 5000) cache.clear();
                cache.set(key, hit);
            }
            return entitlement(member, hit.account);
        },
        // Today's limits, so an outage of the table never takes a service away.
        fallback: (member) => ({ quotas: quotasFor(null, 'legacy', nowMs()), scope: member.id, peers: [member.id] })
    };
}
