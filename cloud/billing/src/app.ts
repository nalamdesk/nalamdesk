import * as crypto from 'node:crypto';
import {
    createDeviceAuthenticator, ed25519PublicKey, inForce, isBillingPeriod, isPaidPlanId, PLAN_PRICES, quotasFor,
    type BillingPeriod, type DeviceRegistry, type Member, type NonceStore, type PaidPlanId, type PlanId, type PlanStore
} from '@nalamdesk/cloud-shared';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { activate, type ActivationDeps } from './activate.js';
import { memberFor } from './identity.js';
import { stdoutLogger, type BillingLogger } from './log.js';
import type { Order, OrderStore } from './orders.js';
import { periodNow, quote } from './purchase.js';
import { testKeys, validWebhook, type FailedAttempt, type PaymentProvider, type RazorpayKeys } from './razorpay.js';

export interface BillingDeps {
    keys: () => Promise<RazorpayKeys | null>;
    provider: PaymentProvider;
    plans: PlanStore;
    orders: OrderStore;
    client: ActivationDeps['client'];
    clinics: DeviceRegistry;
    nonces: NonceStore;
    floor: PlanId;
    nowMs?: () => number;
    logger?: BillingLogger;
}

const HOUR_MS = 3_600_000;
/** How long a payment link stays payable; asking again reuses it. */
const LINK_MS = 24 * HOUR_MS;
const LINKS_PER_DAY = 10;
/** Longer than the call that makes a link may take. */
const CLAIM_MS = 20_000;
const PROOF_SKEW_MS = 5 * 60_000;

/** What a second identity signs to share the plan being bought. */
export const linkMessage = (deviceId: string, alsoDeviceId: string, timestamp: string) =>
    JSON.stringify(['nalamdesk-billing-link-v1', deviceId, alsoDeviceId, timestamp]);

const text = (value: unknown, max: number) => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);

function contact(input: any): { name?: string; email?: string; contact?: string } | undefined {
    const name = text(input?.name, 120);
    const email = text(input?.email, 120);
    const phone = text(input?.phone, 20);
    const customer = {
        ...(name ? { name } : {}),
        ...(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? { email } : {}),
        ...(/^\+?[\d ()-]{7,20}$/.test(phone) ? { contact: phone } : {})
    };
    return Object.keys(customer).length ? customer : undefined;
}

export function createBillingApp(deps: BillingDeps): Hono {
    const app = new Hono();
    const log = deps.logger ?? stdoutLogger;
    const now = deps.nowMs ?? Date.now;
    const authenticator = createDeviceAuthenticator({ audience: 'billing', devices: deps.clinics, nonces: deps.nonces, nowMs: now });

    app.use('*', async (c, next) => {
        await next();
        c.res.headers.set('Cache-Control', 'no-store');
    });
    app.use('*', bodyLimit({ maxSize: 64 * 1024 }));
    app.get('/health', (c) => c.json({ ok: true }));

    async function signed(c: Context): Promise<{ member: Member; deviceId: string; body: Uint8Array } | Response> {
        const body = new Uint8Array(await c.req.arrayBuffer());
        const url = new URL(c.req.url);
        const result = await authenticator.authenticate({
            method: c.req.method, path: url.pathname, query: url.search.slice(1), headers: c.req.raw.headers, body
        });
        if (!result.ok) {
            return c.json({ error: result.code, ...(result.serverTimeMs ? { serverTime: result.serverTimeMs } : {}) }, result.status as 401);
        }
        return { member: memberFor(result.deviceId, result.clinicId), deviceId: result.deviceId, body };
    }

    /** The clinic's other identity, proven by its own key; null if the proof is bad. */
    async function proven(deviceId: string, also: any): Promise<Member | null> {
        const other = String(also?.deviceId ?? '');
        const timestamp = String(also?.timestamp ?? '');
        if (!/^[A-Za-z0-9_-]{8,64}$/.test(other) || other === deviceId || !/^\d{13}$/.test(timestamp) || Math.abs(now() - Number(timestamp)) > PROOF_SKEW_MS) return null;
        const device = await deps.clinics.get(other, { fresh: true });
        if (!device || device.status !== 'active') return null;
        const valid = crypto.verify(null, Buffer.from(linkMessage(deviceId, other, timestamp)), ed25519PublicKey(device.signingPublicKey),
            Buffer.from(String(also?.signature ?? ''), 'base64url'));
        return valid ? memberFor(other, device.clinicId) : null;
    }

    async function confirmed(order: Order, paymentId: string, route: 'webhook' | 'plan'): Promise<void> {
        const outcome = await activate(deps, order.orderId, paymentId, now());
        log({ route, status: 200, code: outcome, member: `${order.member.kind}:${order.member.id}`, orderId: order.orderId, paymentId });
    }

    /** Asks Razorpay about unpaid links, so a lost webhook still gets the clinic its plan. */
    async function reconcile(keys: RazorpayKeys, member: Member): Promise<{ orders: Order[]; failures: Map<string, FailedAttempt> }> {
        const failures = new Map<string, FailedAttempt>();
        const { orderIds } = await deps.orders.history(member);
        const orders = (await Promise.all(orderIds.map((id) => deps.orders.order(id)))).filter((order): order is Order => !!order);
        const open = orders.filter((order) => order.status === 'created' && order.testMode === testKeys(keys) && now() < order.expiresAt + 7 * 24 * HOUR_MS);
        let changed = false;
        for (const order of open.slice(0, 3)) {
            try {
                const link = await deps.provider.fetchLink(keys, order.linkId);
                if (link.failed) failures.set(order.orderId, link.failed);
                if (link.status !== 'paid' || link.currency !== 'INR' || link.amountPaid < order.amount || !link.paymentId) continue;
                await confirmed(order, link.paymentId, 'plan');
                changed = true;
            } catch (error) {
                log({ route: 'plan', status: 200, code: (error as Error).message.startsWith('razorpay_') ? (error as Error).message : 'reconcile_failed', orderId: order.orderId });
            }
        }
        if (!changed) return { orders, failures };
        return { orders: (await Promise.all(orderIds.map((id) => deps.orders.order(id)))).filter((order): order is Order => !!order), failures };
    }

    app.post('/billing/checkout', async (c) => {
        const request = await signed(c);
        if (request instanceof Response) return request;
        const { member, deviceId } = request;
        const id = `${member.kind}:${member.id}`;
        const refuse = (status: 400 | 409 | 429 | 502 | 503, code: string) => {
            log({ route: 'checkout', status, code, member: id });
            return c.json({ error: code }, status);
        };
        let input: any;
        try {
            input = JSON.parse(Buffer.from(request.body).toString('utf8'));
        } catch {
            return refuse(400, 'bad_request');
        }
        const plan: unknown = input?.plan;
        const period: unknown = input?.period ?? 'year';
        if (!isPaidPlanId(plan) || !isBillingPeriod(period)) return refuse(400, 'bad_request');
        const keys = await deps.keys();
        if (!keys) return refuse(503, 'billing_not_configured');
        let also: Member | undefined;
        if (input.also !== undefined) {
            const other = await proven(deviceId, input.also);
            if (!other) return refuse(400, 'bad_link_proof');
            also = other;
        }
        const account = await deps.plans.accountFor(member) ?? (also ? await deps.plans.accountFor(also) : null);
        const price = quote(account, plan, period, now());
        if (!price.ok) return refuse(409, price.code);

        const history = await deps.orders.history(member);
        const latest = history.orderIds[0] ? await deps.orders.order(history.orderIds[0]) : null;
        const reply = (order: Order) => {
            log({ route: 'checkout', status: 200, member: id, orderId: order.orderId });
            return c.json({ orderId: order.orderId, url: order.url, amount: order.amount, currency: 'INR', testMode: order.testMode });
        };
        // The same link again, so two taps cannot become two payments.
        if (latest && latest.status === 'created' && latest.plan === plan && latest.period === period && latest.kind === price.kind && latest.testMode === testKeys(keys)
            && now() < latest.expiresAt - HOUR_MS && latest.also?.id === also?.id) return reply(latest);

        // Another checkout is making its link right now.
        if (history.orderIds.length && !latest && now() - history.claimedAt < CLAIM_MS) return refuse(409, 'busy');

        const day = new Date(now()).toISOString().slice(0, 10);
        if (history.day === day && history.made >= LINKS_PER_DAY) return refuse(429, 'daily_limit');
        const orderId = `ord_${crypto.randomBytes(12).toString('hex')}`;
        const expiresAt = now() + LINK_MS;
        const claimed = await deps.orders.claim(member, history, orderId, day, now());
        if (!claimed) return refuse(409, 'busy');
        let link;
        try {
            link = await deps.provider.createLink(keys, {
                amount: price.amount, referenceId: orderId, expiresAt, customer: contact(input.customer),
                description: `NalamDesk ${plan === 'pro' ? 'Pro' : 'Starter'} plan, one ${period}`
            });
        } catch (error) {
            await deps.orders.release(member, claimed);
            return refuse(502, (error as Error).message.startsWith('razorpay_') ? (error as Error).message : 'provider_unreachable');
        }
        const order: Order = {
            orderId, member, ...(also ? { also } : {}), plan, period, kind: price.kind, amount: price.amount, status: 'created',
            linkId: link.id, url: link.url, createdAt: now(), expiresAt, testMode: testKeys(keys)
        };
        await deps.orders.add(order);
        return reply(order);
    });

    app.get('/billing/plan', async (c) => {
        const request = await signed(c);
        if (request instanceof Response) return request;
        const { member } = request;
        const keys = await deps.keys();
        const { orders, failures } = keys ? await reconcile(keys, member) : { orders: [], failures: new Map<string, FailedAttempt>() };
        const account = await deps.plans.accountFor(member);
        const plan = account ? inForce(account, now()) : null;
        const offer = (id: PaidPlanId, period: BillingPeriod) => {
            const price = quote(account, id, period, now());
            return { plan: id, period, price: PLAN_PRICES[id][period], quotas: quotasFor(null, id, now()),
                ...(price.ok ? { kind: price.kind, amount: price.amount } : { unavailable: price.code }) };
        };
        const pending = orders.find((order) => order.status === 'created' && now() < order.expiresAt);
        const failed = pending && failures.get(pending.orderId);
        return c.json({
            configured: !!keys,
            testMode: !!keys && testKeys(keys),
            enforced: deps.floor === 'free',
            plan,
            paidUntil: plan && account?.periodEnd ? account.periodEnd : null,
            next: plan && account?.next && now() < account.next.at ? account.next : null,
            quotas: quotasFor(account, deps.floor, now()),
            period: plan && account?.source === 'prepaid' ? periodNow(account, now()) : null,
            offers: (['month', 'year'] as const).flatMap((period) => [offer('starter', period), offer('pro', period)]),
            pending: pending ? { url: pending.url, plan: pending.plan, period: pending.period, amount: pending.amount,
                ...(failed ? { failed: { at: failed.at, reason: text(failed.reason, 200) } } : {}) } : null,
            payments: orders.filter((order) => order.status !== 'created').map((order) =>
                ({ at: order.paidAt, plan: order.plan, period: order.period, amount: order.amount, paymentId: order.paymentId, needsReview: order.status === 'review' }))
        });
    });

    app.post('/billing/webhook', async (c) => {
        const body = new Uint8Array(await c.req.arrayBuffer());
        const keys = await deps.keys();
        if (!keys?.webhookSecret) return c.json({ error: 'billing_not_configured' }, 503);
        if (!validWebhook(body, c.req.header('x-razorpay-signature') ?? '', keys.webhookSecret)) {
            log({ route: 'webhook', status: 401, code: 'bad_signature' });
            return c.json({ error: 'bad_signature' }, 401);
        }
        let event: any;
        try {
            event = JSON.parse(Buffer.from(body).toString('utf8'));
        } catch {
            return c.json({ error: 'bad_request' }, 400);
        }
        // A refund is rare and may be partial: a person decides what happens to the plan.
        if (event?.event === 'refund.processed') {
            log({ route: 'webhook', status: 200, code: 'needs_review', paymentId: text(event?.payload?.refund?.entity?.payment_id, 40) });
            return c.json({ ok: true });
        }
        if (event?.event !== 'payment_link.paid') return c.json({ ok: true });
        const link = event.payload?.payment_link?.entity;
        const payment = event.payload?.payment?.entity;
        const order = await deps.orders.order(text(link?.reference_id, 40));
        // Not one of ours, such as a link made by hand in the dashboard.
        if (!order || order.linkId !== link?.id) return c.json({ ok: true });
        if (payment?.status !== 'captured' || payment?.currency !== 'INR' || !(Number(link?.amount_paid) >= order.amount) || typeof payment?.id !== 'string') {
            log({ route: 'webhook', status: 200, code: 'needs_review', orderId: order.orderId });
            return c.json({ ok: true });
        }
        await confirmed(order, payment.id, 'webhook');
        return c.json({ ok: true });
    });

    return app;
}

