import { TransactWriteItemsCommand, type DynamoDBClient } from '@aws-sdk/client-dynamodb';
import type { Account, Member, PlanStore } from '@nalamdesk/cloud-shared';
import { settle } from './purchase.js';
import type { Order, OrderStore } from './orders.js';

export interface ActivationDeps {
    plans: PlanStore;
    orders: OrderStore;
    client: Pick<DynamoDBClient, 'send'>;
}

export type Activation = 'activated' | 'already' | 'needs_review';

const raced = (error: unknown) => (error as Error)?.name === 'TransactionCanceledException';

/**
 * Turns a confirmed payment into the plan it bought, once, however many times
 * Razorpay or a status check reports it. The plan and the order's `paid` mark
 * are written together.
 */
export async function activate(deps: ActivationDeps, orderId: string, paymentId: string, paidAt: number): Promise<Activation | 'unknown'> {
    for (let attempt = 0; ; attempt++) {
        const order = await deps.orders.order(orderId);
        if (!order) return 'unknown';
        if (order.status !== 'created') return order.status === 'paid' ? 'already' : 'needs_review';
        const { member, account } = await holder(deps.plans, order);
        const actor = `razorpay ${paymentId}`;
        try {
            const paid = (current: Account | null) => settle(current, order.plan, order.period, order.amount, order.createdAt, paidAt);
            if (!paid(account)) {
                await deps.client.send(new TransactWriteItemsCommand({
                    TransactItems: [deps.orders.close(order, { status: 'review', paidAt, paymentId })]
                }));
                return 'needs_review';
            }
            const saved = await deps.plans.setSubscription(member, (current) => {
                const next = paid(current);
                // The account moved since it was read: try again from the top.
                if (!next) throw Object.assign(new Error('moved'), { name: 'TransactionCanceledException' });
                return next;
            }, actor, [deps.orders.close(order, { status: 'paid', paidAt, paymentId })]);
            await share(deps.plans, saved, order, actor);
            return 'activated';
        } catch (error) {
            if (!raced(error) || attempt >= 3) throw error;
        }
    }
}

/** The clinic identity whose account the plan goes on: the first that has one. */
async function holder(plans: PlanStore, order: Order): Promise<{ member: Member; account: Account | null }> {
    const own = await plans.accountFor(order.member);
    if (own) return { member: order.member, account: own };
    const other = order.also ? await plans.accountFor(order.also) : null;
    return other ? { member: order.also!, account: other } : { member: order.member, account: null };
}

/** Puts the clinic's other identity on the same account, unless it has its own. */
async function share(plans: PlanStore, account: Account, order: Order, actor: string): Promise<void> {
    for (const member of [order.member, order.also]) {
        if (member && !await plans.accountFor(member)) await plans.link(account.accountId, member, actor);
    }
}
