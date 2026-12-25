import { GetItemCommand, PutItemCommand, type AttributeValue, type DynamoDBClient, type TransactWriteItem } from '@aws-sdk/client-dynamodb';
import { isPaidPlanId, type Member, type PaidPlanId } from '@nalamdesk/cloud-shared';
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
    /** New links made on `day`, to cap them. */
    day: string;
    made: number;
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
    return {
        orderId: item['orderId']!.S!, member, plan, status,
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
        pk: S(`order#${order.orderId}`), orderId: S(order.orderId), member: ref(order.member), plan: S(order.plan), kind: S(order.kind),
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
            made: Number(item?.['made']?.N ?? 0)
        };
    }

    async add(order: Order, history: History, day: string): Promise<void> {
        await this.put(orderItem(order));
        await this.put({
            pk: S(historyKey(order.member)),
            orderIds: { L: [order.orderId, ...history.orderIds].slice(0, KEPT).map(S) },
            day: S(day), made: N(history.day === day ? history.made + 1 : 1)
        });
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
