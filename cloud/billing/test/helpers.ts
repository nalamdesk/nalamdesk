import * as crypto from 'node:crypto';
import { ed25519PublicKeyRaw, fakeAccountsTable, PlanStore, signRequest, type DeviceRecord, type PlanId } from '@nalamdesk/cloud-shared';
import { createBillingApp, linkMessage } from '../src/app.js';
import { clinicRegistry } from '../src/identity.js';
import { OrderStore } from '../src/orders.js';
import type { LinkState, NewLink, PaymentProvider, RazorpayKeys } from '../src/razorpay.js';
import type { BillingLogEntry } from '../src/log.js';

export const NOW = Date.UTC(2026, 11, 25, 6, 0, 0);
const BASE = 'http://billing.test';
export const WEBHOOK_SECRET = 'webhook-secret-for-tests';

export function keyPair() {
    const { privateKey } = crypto.generateKeyPairSync('ed25519');
    const publicKey = ed25519PublicKeyRaw(privateKey);
    return { privateKey, publicKey };
}

export interface Clinic { privateKey: crypto.KeyObject; deviceId: string; memberId: string }

export function setup(options: { keys?: RazorpayKeys | null; floor?: PlanId } = {}) {
    const clock = { now: NOW };
    const table = fakeAccountsTable();
    const plans = new PlanStore('accounts', table.client, () => clock.now);
    const orders = new OrderStore('accounts', table.client);
    const records = new Map<string, DeviceRecord>();
    const registry = { get: async (id: string) => records.get(id) ?? null };
    const keys = { value: options.keys === undefined ? { keyId: 'rzp_test_1', keySecret: 's', webhookSecret: WEBHOOK_SECRET } : options.keys };
    const links = new Map<string, NewLink & { state: LinkState }>();
    const provider: PaymentProvider & { fail?: boolean } = {
        async createLink(_keys, link) {
            if (provider.fail) throw new Error('razorpay_500');
            const id = `plink_${links.size + 1}`;
            links.set(id, { ...link, state: { status: 'created', amountPaid: 0, currency: 'INR', referenceId: link.referenceId } });
            return { id, url: `https://rzp.test/${id}` };
        },
        async fetchLink(_keys, id) { return links.get(id)!.state; }
    };
    const nonces = new Set<string>();
    const logs: BillingLogEntry[] = [];
    const app = createBillingApp({
        keys: async () => keys.value, provider, plans, orders, client: table.client,
        clinics: clinicRegistry(registry, registry),
        nonces: { claim: async (key) => !nonces.has(key) && !!nonces.add(key) },
        floor: options.floor ?? 'legacy', nowMs: () => clock.now, logger: (entry) => logs.push(entry)
    });

    /** A clinic with a backup folder (a 64-hex key ID) or a paired device. */
    function clinic(kind: 'backup' | 'relay' = 'backup', status: 'active' | 'revoked' = 'active'): Clinic {
        const pair = keyPair();
        const deviceId = kind === 'backup' ? crypto.createHash('sha256').update(pair.publicKey).digest('hex') : `dev_${crypto.randomBytes(8).toString('hex')}`;
        const memberId = kind === 'backup' ? crypto.randomBytes(16).toString('hex') : `cln_${crypto.randomBytes(10).toString('hex')}`;
        records.set(deviceId, { deviceId, clinicId: memberId, hipId: '', status, signingPublicKey: pair.publicKey });
        return { privateKey: pair.privateKey, deviceId, memberId };
    }

    async function call(who: Clinic, method: 'GET' | 'POST', path: string, body?: unknown, tweak: (h: Record<string, string>) => void = () => {}) {
        const encoded = body === undefined ? new Uint8Array() : Buffer.from(JSON.stringify(body));
        const headers = signRequest({ privateKey: who.privateKey, deviceId: who.deviceId, audience: 'billing', method, path, body: encoded, nowMs: clock.now });
        tweak(headers);
        const res = await app.request(`${BASE}${path}`, { method, headers, ...(body === undefined ? {} : { body: encoded }) });
        return { status: res.status, body: await res.json() as any };
    }

    const proof = (from: Clinic, other: Clinic) => {
        const timestamp = String(clock.now);
        return { deviceId: other.deviceId, timestamp,
            signature: crypto.sign(null, Buffer.from(linkMessage(from.deviceId, other.deviceId, timestamp)), other.privateKey).toString('base64url') };
    };

    /** Razorpay's side: marks a link paid and, unless lost, sends the webhook. */
    async function pay(linkUrl: string, how: { webhook?: boolean; secret?: string; amount?: number } = {}) {
        const id = linkUrl.split('/').at(-1)!;
        const link = links.get(id)!;
        const amount = how.amount ?? link.amount;
        link.state = { ...link.state, status: 'paid', amountPaid: amount, paymentId: `pay_${id}` };
        if (how.webhook === false) return { status: 0, body: null as any };
        return webhook({
            event: 'payment_link.paid',
            payload: {
                payment_link: { entity: { id, reference_id: link.referenceId, amount_paid: amount } },
                payment: { entity: { id: `pay_${id}`, status: 'captured', currency: 'INR', amount } }
            }
        }, how.secret);
    }

    async function webhook(event: unknown, secret = WEBHOOK_SECRET) {
        const raw = JSON.stringify(event);
        const res = await app.request(`${BASE}/billing/webhook`, {
            method: 'POST', body: raw, headers: { 'x-razorpay-signature': crypto.createHmac('sha256', secret).update(raw).digest('hex') }
        });
        return { status: res.status, body: await res.json() as any };
    }

    const account = (who: Clinic, kind: 'backup' | 'relay' = 'backup') => plans.accountFor({ kind, id: who.memberId });

    return { app, table, plans, orders, links, logs, clock, keys, provider, clinic, call, proof, pay, webhook, account };
}
