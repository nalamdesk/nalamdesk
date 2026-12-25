import { GetItemCommand, PutItemCommand, type AttributeValue, type DynamoDBClient, type TransactWriteItem } from '@aws-sdk/client-dynamodb';
import { isBillingPeriod, isPaidPlanId, type BillingPeriod, type Member, type PaidPlanId } from '@nalamdesk/cloud-shared';
import type { PurchaseKind } from './purchase.js';

// Orders live in Core's accounts table, beside the plans they buy:
//   order#<orderId>           one payment link and what became of it
//   billing#<kind>#<id>       a member's latest orders, newest first
// Cloud IDs, amounts and Razorpay's IDs; no names or contact details.

export interface Order {
    orderId: string;
    member: Member;
    /** Another identity of the same clinic, to share the plan with. */
    also?: Member;
    plan: PaidPlanId;
    period: BillingPeriod;
    kind: PurchaseKind;
    /** Paise. */
    amount: number;
    status: 'created' | 'paid' | 'review';
    linkId: string;
    url: string;
    createdAt: number;
    expiresAt: number;
    testMode: boolean;
    paidAt?: number;
    paymentId?: string;
}

export interface History {
    orderIds: string[];
    /** New links started on `day`, to cap them. */
    day: string;
    made: number;
    /** When the newest order ID was taken; its order follows once the link is made. */
    claimedAt: number;
    version: number;
}

const KEPT = 12;
type Client = Pick<DynamoDBClient, 'send'>;
type Item = Record<string, AttributeValue>;

const S = (value: string) => ({ S: value });
const N = (value: number) => ({ N: String(value) });
const historyKey = (member: Member) => `billing#${member.kind}#${member.id}`;

function memberOf(value: AttributeValue | undefined): Member | undefined {
    const [kind, id] = (value?.S ?? '').split(':');
    return (kind === 'relay' || kind === 'backup') && id ? { kind, id } : undefined;
}

function toOrder(item: Item | undefined): Order | null {
    const member = memberOf(item?.['member']);
    const plan = item?.['plan']?.S;
    const status = item?.['status']?.S;
    if (!item || !member || !isPaidPlanId(plan) || (status !== 'created' && status !== 'paid' && status !== 'review')) return null;
    const also = memberOf(item['also']);
    const period = item['period']?.S;
    return {
        orderId: item['orderId']!.S!, member, plan, status, period: isBillingPeriod(period) ? period : 'year',
        kind: item['kind']!.S as PurchaseKind,
        amount: Number(item['amount']!.N), linkId: item['linkId']!.S!, url: item['url']!.S!,
        createdAt: Number(item['createdAt']!.N), expiresAt: Number(item['expiresAt']!.N), testMode: !!item['testMode']?.BOOL,
        ...(also ? { also } : {}),
        ...(item['paidAt']?.N ? { paidAt: Number(item['paidAt'].N) } : {}),
        ...(item['paymentId']?.S ? { paymentId: item['paymentId'].S } : {})
    };
}

function orderItem(order: Order): Item {
    const ref = (member: Member) => S(`${member.kind}:${member.id}`);
    return {
        pk: S(`order#${order.orderId}`), orderId: S(order.orderId), member: ref(order.member), plan: S(order.plan), period: S(order.period), kind: S(order.kind),
        amount: N(order.amount), status: S(order.status), linkId: S(order.linkId), url: S(order.url),
        createdAt: N(order.createdAt), expiresAt: N(order.expiresAt), testMode: { BOOL: order.testMode },
        ...(order.also ? { also: ref(order.also) } : {}),
        ...(order.paidAt !== undefined ? { paidAt: N(order.paidAt) } : {}),
        ...(order.paymentId ? { paymentId: S(order.paymentId) } : {})
    };
}

export class OrderStore {
    constructor(private readonly tableName: string, private readonly client: Client) {}

    private async get(pk: string): Promise<Item | undefined> {
        return (await this.client.send(new GetItemCommand({ TableName: this.tableName, Key: { pk: S(pk) }, ConsistentRead: true }))).Item;
    }

    private async put(item: Item): Promise<void> {
        await this.client.send(new PutItemCommand({ TableName: this.tableName, Item: item }));
    }

    async order(orderId: string): Promise<Order | null> {
        return toOrder(await this.get(`order#${orderId}`));
    }

    async history(member: Member): Promise<History> {
        const item = await this.get(historyKey(member));
        return {
            orderIds: (item?.['orderIds']?.L ?? []).flatMap((value) => (value.S ? [value.S] : [])),
            day: item?.['day']?.S ?? '',
            made: Number(item?.['made']?.N ?? 0),
            claimedAt: Number(item?.['claimedAt']?.N ?? 0),
            version: Number(item?.['version']?.N ?? 0)
        };
    }

    /**
     * Puts `orderId` at the front of the member's history and counts it against
     * the day, before its link is made: of two checkouts at once only one gets
     * the slot, and an order with a link is never missing from the history.
     * Returns the history as written, or null when another call wrote first.
     */
    async claim(member: Member, history: History, orderId: string, day: string, nowMs: number): Promise<History | null> {
        return this.write(member, history.version, {
            orderIds: [orderId, ...history.orderIds].slice(0, KEPT),
            day, made: history.day === day ? history.made + 1 : 1, claimedAt: nowMs, version: history.version + 1
        });
    }

    /** Takes a claimed order ID out again when no link was made; it still counts. */
    async release(member: Member, claimed: History): Promise<void> {
        await this.write(member, claimed.version, { ...claimed, orderIds: claimed.orderIds.slice(1), claimedAt: 0, version: claimed.version + 1 });
    }

    private async write(member: Member, seen: number, next: History): Promise<History | null> {
        try {
            await this.client.send(new PutItemCommand({
                TableName: this.tableName,
                Item: {
                    pk: S(historyKey(member)), orderIds: { L: next.orderIds.map(S) }, day: S(next.day),
                    made: N(next.made), claimedAt: N(next.claimedAt), version: N(next.version)
                },
                ...(seen
                    ? { ConditionExpression: '#v = :v', ExpressionAttributeNames: { '#v': 'version' }, ExpressionAttributeValues: { ':v': N(seen) } }
                    : { ConditionExpression: 'attribute_not_exists(pk)' })
            }));
        } catch (error) {
            if ((error as Error).name === 'ConditionalCheckFailedException') return null;
            throw error;
        }
        return next;
    }

    async add(order: Order): Promise<void> {
        await this.put(orderItem(order));
    }

    /** The write that moves an unpaid order on; it fails if another call already did. */
    close(order: Order, change: { status: 'paid' | 'review'; paidAt: number; paymentId: string }): TransactWriteItem {
        return { Put: {
            TableName: this.tableName, Item: orderItem({ ...order, ...change }),
            ConditionExpression: '#s = :created',
            ExpressionAttributeNames: { '#s': 'status' },
            ExpressionAttributeValues: { ':created': S('created') }
        } };
    }
}
