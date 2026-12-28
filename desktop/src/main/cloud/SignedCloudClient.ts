import type * as crypto from 'node:crypto';
import { ConcurrencyLimit } from './ConcurrencyLimit';
import { signedHeaders, type Audience } from './requestSigning';

export type { Audience } from './requestSigning';

export interface CloudResponse {
    status: number;
    body: any;
}

/** A signed ABDM call through the relay, such as `POST /abdm/gateway/...`, as the paired facility. */
export type AbdmRelaySend = (method: 'GET' | 'POST', path: string, body?: unknown, headers?: AbdmRequestHeaders) => Promise<CloudResponse>;

/**
 * ABDM headers the desktop may set on a relayed call: the REQUEST-ID that
 * gateway callbacks echo back, and the link token for HIP-initiated linking.
 * The relay forwards them; everything else it sets itself.
 */
export interface AbdmRequestHeaders {
    'request-id'?: string;
    'x-link-token'?: string;
    /** The ABHA enrolment transaction, read from this header on GET suggestion. */
    'transaction_id'?: string;
    /** The patient's own token (`Bearer <jwt>`) from an ABHA login, for profile and card reads. */
    'x-token'?: string;
}

const ABDM_HEADER_NAMES = ['request-id', 'x-link-token', 'transaction_id', 'x-token'] as const;

export interface SigningIdentity {
    deviceId: string;
    hipId: string;
    privateKey: crypto.KeyObject;
}

export interface SignedCloudClientDeps {
    /** Base URL per service (no trailing slash), or null when this build has none. */
    baseUrl: (audience: Audience) => string | null;
    /** The paired device, or null before pairing. */
    identity: () => SigningIdentity | null;
    /** Called when the cloud says the device that signed (`deviceId`) was revoked or replaced. */
    onRevoked?: (code: 'device_revoked' | 'device_unknown', deviceId: string) => void | Promise<void>;
    fetchFn?: typeof fetch;
    nowMs?: () => number;
    timeoutMs?: number;
    /** Waits before a 429 retry; tests pass a fake. */
    sleep?: (ms: number) => Promise<void>;
}

export class CloudUnavailableError extends Error {
    constructor(readonly code: 'not_configured' | 'not_paired' | 'network', message: string) {
        super(message);
    }
}

const REQUEST_TIMEOUT_MS = 15_000;
// The relay runs few Lambda instances (one per sandbox stage), so a burst of
// calls right after login would be throttled. Two at a time, the rest queue.
export const RELAY_MAX_IN_FLIGHT = 2;
// A 429 is retried once, after the cloud's Retry-After, capped so the desk
// never waits long; a spent daily quota is not retried at all.
const RETRY_DEFAULT_MS = 1_000;
const RETRY_MAX_MS = 5_000;

// The relay forwards Accept to ABDM, which answers 406 on the ABHA card
// routes (an image) when only JSON is accepted. JSON stays preferred.
const ACCEPT = 'application/json, */*;q=0.8';

interface SentResponse extends CloudResponse {
    retryAfterMs?: number;
}

export interface SignedOptions {
    hipId?: string;
    /** Unsigned ABDM headers passed on to the gateway; only the names in `AbdmRequestHeaders` are sent. */
    headers?: AbdmRequestHeaders;
    /** For a call that takes longer than the rest. */
    timeoutMs?: number;
}

function abdmHeaders(headers: AbdmRequestHeaders | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    for (const name of ABDM_HEADER_NAMES) {
        const value = headers?.[name];
        // Printable ASCII; the X-token alone carries a space ("Bearer <jwt>").
        if (typeof value === 'string' && /^[\x21-\x7e](?:[\x20-\x7e]{0,4094}[\x21-\x7e])?$/.test(value)) out[name] = value;
    }
    return out;
}

/**
 * HTTP to the relay and booking API (#154). Paired calls carry an Ed25519
 * signature over the canonical request; pairing calls are plain JSON whose
 * body the caller signs. If the computer's clock is off by more than the
 * cloud's 60-second window, the cloud answers `clock_skew` with its own
 * time; the client keeps the offset and signs once more.
 */
export class SignedCloudClient {
    private offsetMs = 0;
    private readonly fetchFn: typeof fetch;
    private readonly localNow: () => number;
    private readonly sleep: (ms: number) => Promise<void>;
    private readonly limits: Partial<Record<Audience, ConcurrencyLimit>> = { relay: new ConcurrencyLimit(RELAY_MAX_IN_FLIGHT) };

    constructor(private readonly deps: SignedCloudClientDeps) {
        this.fetchFn = deps.fetchFn ?? fetch;
        this.localNow = deps.nowMs ?? Date.now;
        this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    }

    /** Cloud time as best known: the local clock plus the last offset the cloud reported. */
    now(): number {
        return this.localNow() + this.offsetMs;
    }

    /** Records the cloud's time from a `clock_skew` answer. Returns false if it carried none. */
    adjustClock(response: CloudResponse): boolean {
        const serverTime = Number(response.body?.serverTime);
        if (response.status !== 401 || response.body?.error !== 'clock_skew' || !Number.isFinite(serverTime)) return false;
        this.offsetMs = serverTime - this.localNow();
        return true;
    }

    /** The same client (and clock offset) signing as a given key; used to finish a key rotation. */
    withIdentity(identity: SigningIdentity): Pick<SignedCloudClient, 'signed'> {
        return { signed: (audience, method, path, body, options) => this.signedAs(identity, audience, method, path, body, options) };
    }

    configured(audience: Audience): boolean {
        return !!this.deps.baseUrl(audience);
    }

    /** Unsigned JSON call (pairing endpoints, which carry their own signature in the body). */
    async plain(audience: Audience, method: string, path: string, body: unknown): Promise<CloudResponse> {
        const encoded = Buffer.from(JSON.stringify(body), 'utf8');
        const response = await this.send(audience, method, path, encoded, { 'content-type': 'application/json' });
        delete response.retryAfterMs;
        return response;
    }

    /** Signed call as the paired device. `path` may carry a query string. */
    async signed(audience: Audience, method: string, path: string, body?: unknown, options: SignedOptions = {}): Promise<CloudResponse> {
        const identity = this.deps.identity();
        if (!identity) throw new CloudUnavailableError('not_paired', 'This computer is not paired with NalamDesk Cloud.');
        return this.signedAs(identity, audience, method, path, body, options);
    }

    private async signedAs(identity: SigningIdentity, audience: Audience, method: string, path: string, body?: unknown, options: SignedOptions = {}): Promise<CloudResponse> {
        const encoded = body === undefined ? new Uint8Array() : Buffer.from(JSON.stringify(body), 'utf8');
        const [pathOnly, query = ''] = path.split('?', 2) as [string, string?];
        const attempt = () => this.send(audience, method, path, encoded, {
            ...abdmHeaders(options.headers),
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
            ...signedHeaders({
                privateKey: identity.privateKey,
                deviceId: identity.deviceId,
                audience,
                method,
                path: pathOnly,
                query,
                body: encoded,
                hipId: options.hipId,
                nowMs: this.now()
            })
        }, options.timeoutMs);
        let response = await attempt();
        if (this.adjustClock(response)) response = await attempt();
        if (isRetryable429(response)) {
            // Signed afresh: the retry gets its own timestamp and nonce.
            await this.sleep(Math.min(response.retryAfterMs ?? RETRY_DEFAULT_MS, RETRY_MAX_MS));
            response = await attempt();
        }
        delete response.retryAfterMs;
        if (response.status === 401 && (response.body?.error === 'device_revoked' || response.body?.error === 'device_unknown')) {
            await this.deps.onRevoked?.(response.body.error, identity.deviceId);
        }
        return response;
    }

    private send(audience: Audience, method: string, path: string, body: Uint8Array, headers: Record<string, string>, timeoutMs?: number): Promise<SentResponse> {
        const limit = this.limits[audience];
        const now = () => this.sendNow(audience, method, path, body, headers, timeoutMs);
        return limit ? limit.run(now) : now();
    }

    private async sendNow(audience: Audience, method: string, path: string, body: Uint8Array, headers: Record<string, string>, timeoutMs?: number): Promise<SentResponse> {
        const base = this.deps.baseUrl(audience);
        if (!base) throw new CloudUnavailableError('not_configured', 'NalamDesk Cloud is not configured in this build.');
        let res: Response;
        try {
            res = await this.fetchFn(`${base}${path}`, {
                method,
                headers: { accept: ACCEPT, ...headers },
                body: body.length > 0 ? body : undefined,
                signal: AbortSignal.timeout(timeoutMs ?? this.deps.timeoutMs ?? REQUEST_TIMEOUT_MS)
            });
        } catch (error) {
            throw new CloudUnavailableError('network', `Could not reach NalamDesk Cloud: ${(error as Error).message}`);
        }
        // ABHA cards come back as an image or PDF: hand those over as base64.
        const contentType = String(res.headers.get('content-type') || '').split(';')[0]!.trim().toLowerCase();
        if (/^(image\/|application\/pdf$|application\/octet-stream$)/.test(contentType)) {
            const bytes = Buffer.from(await res.arrayBuffer());
            return { status: res.status, body: { contentType, base64: bytes.toString('base64') } };
        }
        const text = await res.text();
        let parsed: any = null;
        if (text) {
            try {
                parsed = JSON.parse(text);
            } catch {
                parsed = null;
            }
        }
        if (res.status === 429) return { status: res.status, body: parsed, ...retryAfter(res.headers.get('retry-after')) };
        return { status: res.status, body: parsed };
    }
}

/** A throttle worth one retry: not a spent daily quota, which lasts until midnight. */
function isRetryable429(response: SentResponse): boolean {
    return response.status === 429 && response.body?.error !== 'daily_quota_exceeded';
}

/** Retry-After in seconds, as milliseconds; nothing when absent or not a number. */
function retryAfter(header: string | null): { retryAfterMs?: number } {
    const seconds = Number(header);
    return header !== null && header.trim() !== '' && Number.isFinite(seconds) && seconds >= 0 ? { retryAfterMs: seconds * 1000 } : {};
}
