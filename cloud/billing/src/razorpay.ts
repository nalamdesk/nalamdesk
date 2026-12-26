import * as crypto from 'node:crypto';

// The Razorpay calls billing makes, and the check on its webhook. Payment
// links are Razorpay's own hosted page: card and UPI details never come here.

export interface RazorpayKeys {
    keyId: string;
    keySecret: string;
    /** Unset until the webhook is added in the dashboard. */
    webhookSecret?: string;
}

export interface PaymentLink {
    id: string;
    url: string;
}

export interface LinkState {
    status: string;
    amountPaid: number;
    currency: string;
    referenceId: string;
    /** The captured payment, once there is one. */
    paymentId?: string;
    /** Set while the latest try to pay did not go through. */
    failed?: FailedAttempt;
}

export interface FailedAttempt {
    /** Epoch ms. */
    at: number;
    /** Razorpay's words for the payer. */
    reason: string;
}

export interface NewLink {
    amount: number;
    /** Our order ID; Razorpay refuses the same one twice. */
    referenceId: string;
    description: string;
    /** Epoch ms. */
    expiresAt: number;
    customer?: { name?: string; email?: string; contact?: string };
}

export interface PaymentProvider {
    createLink(keys: RazorpayKeys, link: NewLink): Promise<PaymentLink>;
    fetchLink(keys: RazorpayKeys, id: string): Promise<LinkState>;
}

export const testKeys = (keys: RazorpayKeys): boolean => keys.keyId.startsWith('rzp_test_');

export function razorpay(fetchFn: typeof fetch = fetch, base = 'https://api.razorpay.com/v1'): PaymentProvider {
    async function call(keys: RazorpayKeys, method: 'GET' | 'POST', path: string, body?: unknown): Promise<any> {
        const response = await fetchFn(`${base}${path}`, {
            method,
            headers: {
                authorization: `Basic ${Buffer.from(`${keys.keyId}:${keys.keySecret}`).toString('base64')}`,
                ...(body ? { 'content-type': 'application/json' } : {})
            },
            ...(body ? { body: JSON.stringify(body) } : {}),
            signal: AbortSignal.timeout(10_000)
        });
        // Razorpay's error text can quote what was sent, so only the status is kept.
        if (!response.ok) throw new Error(`razorpay_${response.status}`);
        return response.json();
    }
    /** The link only counts what was paid; a try that failed is on its order. */
    async function lastFailure(keys: RazorpayKeys, orderId: string): Promise<FailedAttempt | undefined> {
        const tries = await call(keys, 'GET', `/orders/${encodeURIComponent(orderId)}/payments`);
        const latest = (Array.isArray(tries?.items) ? [...tries.items] : [])
            .sort((a: any, b: any) => Number(b?.created_at ?? 0) - Number(a?.created_at ?? 0))[0];
        if (latest?.status !== 'failed') return undefined;
        return { at: Number(latest.created_at ?? 0) * 1000, reason: String(latest.error_description ?? '') };
    }
    return {
        async createLink(keys, link) {
            const made = await call(keys, 'POST', '/payment_links', {
                amount: link.amount,
                currency: 'INR',
                reference_id: link.referenceId,
                description: link.description,
                expire_by: Math.floor(link.expiresAt / 1000),
                ...(link.customer ? { customer: link.customer } : {}),
                notify: { sms: false, email: false },
                reminder_enable: false,
                // The Razorpay account may carry another business's name; the clinic is paying NalamDesk.
                options: { checkout: { name: 'NalamDesk' } }
            });
            if (typeof made?.id !== 'string' || !/^https:\/\//.test(made?.short_url)) throw new Error('razorpay_reply');
            return { id: made.id, url: made.short_url };
        },
        async fetchLink(keys, id) {
            const link = await call(keys, 'GET', `/payment_links/${encodeURIComponent(id)}`);
            const paid = (Array.isArray(link?.payments) ? link.payments : []).find((p: any) => p?.status === 'captured');
            const failed = link?.status === 'created' && typeof link?.order_id === 'string' ? await lastFailure(keys, link.order_id) : undefined;
            return {
                status: String(link?.status ?? ''),
                amountPaid: Number(link?.amount_paid ?? 0),
                currency: String(link?.currency ?? ''),
                referenceId: String(link?.reference_id ?? ''),
                ...(typeof paid?.payment_id === 'string' ? { paymentId: paid.payment_id } : {}),
                ...(failed ? { failed } : {})
            };
        }
    };
}

/** Razorpay signs the raw body with the webhook secret (HMAC-SHA256, hex). */
export function validWebhook(body: Uint8Array, signature: string, secret: string): boolean {
    const expected = crypto.createHmac('sha256', secret).update(body).digest();
    const given = Buffer.from(signature, 'hex');
    return /^[0-9a-f]{64}$/.test(signature) && crypto.timingSafeEqual(given, expected);
}
