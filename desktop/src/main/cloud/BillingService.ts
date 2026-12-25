import type { BillingDetails, BillingView, Checkout } from '../../shared/billing';
import { signMessage } from './requestSigning';
import { SignedCloudClient, type CloudResponse, type SigningIdentity } from './SignedCloudClient';

/**
 * Buying a NalamDesk Cloud plan (#404). The payment itself happens on the
 * payment company's page in the browser; no card or UPI detail passes through
 * here. A clinic is known by a key it already has: its backup folder's, or
 * the computer paired for ABDM.
 */

export interface BillingDeps {
    baseUrl: () => string | null;
    /** The clinic's keys that exist now, the one to try first at the front. */
    identities: () => (SigningIdentity | null)[];
    fetchFn?: typeof fetch;
    nowMs?: () => number;
}

const NOT_LINKED = 'Turn on cloud backup, and wait for NalamDesk to approve it, or pair this computer for ABDM. Then you can buy a plan.';
const PROVIDER_DOWN = 'The payment company did not answer. Try again in a minute.';

const MESSAGES: Record<string, string> = {
    not_linked: NOT_LINKED,
    billing_not_configured: 'Payments are not set up yet.',
    too_early: 'It is too early to pay for the next one.',
    change_scheduled: 'A plan change is already waiting. Buy again once it has started.',
    credit_exceeds: 'You have paid for more than this costs. Choose a yearly plan, or contact NalamDesk.',
    already_covered: 'Your current plan already covers this.',
    daily_limit: 'Too many payment links were made today. Try again tomorrow.',
    busy: 'A payment link is already being made. Try again in a moment.',
    provider_unreachable: PROVIDER_DOWN,
    clock_skew: 'This computer\'s clock is wrong. Set the date and time, then try again.'
};

export class BillingError extends Error {
    constructor(readonly code: string) {
        super(MESSAGES[code] ?? (code.startsWith('razorpay_') ? PROVIDER_DOWN : `Payment could not be started (${code}).`));
    }
}

const failure = (response: CloudResponse) => new BillingError(String(response.body?.error || `http_${response.status}`));

/** Must match `linkMessage` in cloud/billing/src/app.ts. */
const linkMessage = (deviceId: string, alsoDeviceId: string, timestamp: string) =>
    JSON.stringify(['nalamdesk-billing-link-v1', deviceId, alsoDeviceId, timestamp]);

/** Only an https page is opened, or a local test server's. */
function safeLink(value: unknown): string {
    try {
        const url = new URL(String(value));
        const local = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
        if (url.protocol === 'https:' || (local && url.protocol === 'http:')) return url.href;
    } catch {
        // Falls through to the refusal.
    }
    throw new BillingError('bad_link');
}

/** The screen opens the pending link too, so it passes the same test as a new one. */
function checked(details: BillingDetails): BillingDetails {
    if (!details.pending) return details;
    try {
        return { ...details, pending: { ...details.pending, url: safeLink(details.pending.url) } };
    } catch {
        return { ...details, pending: null };
    }
}

export class BillingService {
    private readonly client: SignedCloudClient;

    constructor(private readonly deps: BillingDeps) {
        this.client = new SignedCloudClient({
            baseUrl: () => deps.baseUrl(), identity: () => null, fetchFn: deps.fetchFn, nowMs: deps.nowMs
        });
    }

    available(): boolean {
        return !!this.deps.baseUrl();
    }

    async status(): Promise<BillingView> {
        if (!this.available()) return { available: false, linked: false };
        let first: BillingDetails | null = null;
        // A plan bought with one key may not be linked to the other yet, so look for the one that has it.
        for (const identity of this.keys()) {
            const response = await this.client.withIdentity(identity).signed('billing', 'GET', '/billing/plan');
            if (response.status === 401 && response.body?.error !== 'clock_skew') continue;
            if (response.status !== 200) throw failure(response);
            const details = checked(response.body as BillingDetails);
            if (details.plan) return { ...details, available: true, linked: true };
            first ??= details;
        }
        return first ? { ...first, available: true, linked: true } : { available: true, linked: false };
    }

    /** Makes (or returns) the payment link for a month or a year of `plan`. */
    async checkout(plan: unknown, period: unknown = 'year'): Promise<Checkout> {
        if ((plan !== 'starter' && plan !== 'pro') || (period !== 'month' && period !== 'year')) throw new BillingError('bad_request');
        const keys = this.keys();
        for (const primary of keys) {
            const other = keys.find((key) => key !== primary);
            const send = (also?: SigningIdentity) => {
                const timestamp = String(Math.round(this.client.now()));
                return this.client.withIdentity(primary).signed('billing', 'POST', '/billing/checkout', {
                    plan,
                    period,
                    ...(also ? { also: {
                        deviceId: also.deviceId, timestamp,
                        signature: signMessage(also.privateKey, linkMessage(primary.deviceId, also.deviceId, timestamp))
                    } } : {})
                });
            };
            let response = await send(other);
            if (response.body?.error === 'bad_link_proof') {
                // The clock is corrected by now; if the other key is still refused, buy without it.
                response = await send(other);
                if (response.body?.error === 'bad_link_proof') response = await send();
            }
            if (response.status === 401 && response.body?.error !== 'clock_skew') continue;
            if (response.status !== 200) throw failure(response);
            return { url: safeLink(response.body.url), amount: Number(response.body.amount), testMode: !!response.body.testMode };
        }
        throw new BillingError('not_linked');
    }

    private keys(): SigningIdentity[] {
        return this.deps.identities().filter((identity): identity is SigningIdentity => !!identity);
    }
}
