import type { Entitlements, RateLimiter } from '@nalamdesk/cloud-shared';
import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { RelayLogger } from './log.js';
import type { DeviceAuthenticator } from './ports.js';
import { publicHttpsUrl, publicPost } from './publicPost.js';

export const DELIVERY = { path: '/hip/deliver', bodyBytes: 5 * 1024 * 1024, timeoutMs: 25_000 };

/** A page of records as ABDM shapes it: only the encrypted parts and what opens them for the requester. */
function isEncryptedPage(payload: unknown): payload is string {
    if (typeof payload !== 'string') return false;
    let page: any;
    try {
        page = JSON.parse(payload);
    } catch {
        return false;
    }
    return !!page && typeof page === 'object' && typeof page.transactionId === 'string'
        && typeof page.keyMaterial?.dhPublicKey?.keyValue === 'string'
        && Array.isArray(page.entries) && page.entries.length > 0
        // Base64, as ciphertext is; a record in the clear is JSON and is refused.
        && page.entries.every((entry: any) => typeof entry?.content === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(entry.content));
}

/**
 * `POST /hip/deliver` { url, payload }: passes on a page of records that a
 * clinic's browser has already encrypted for the requester. A browser cannot
 * post to another hospital itself, nor check that its address is public. The
 * relay cannot open the records, and keeps and logs neither them nor the address.
 */
export function registerDeliveryRoute(app: Hono, deps: {
    devices: DeviceAuthenticator;
    limiter: RateLimiter;
    plans: Entitlements;
    log: RelayLogger;
    nowMs: () => number;
    post?: typeof publicPost;
}): void {
    const refuse = (c: Context, status: number, code: string, extra: Record<string, unknown> = {}) => c.json({ error: code, ...extra }, status as 400);
    const post = deps.post ?? publicPost;

    app.post(DELIVERY.path, bodyLimit({ maxSize: DELIVERY.bodyBytes, onError: (c) => refuse(c, 413, 'body_too_large') }), async (c) => {
        const started = deps.nowMs();
        const raw = new Uint8Array(await c.req.arrayBuffer());
        const auth = await deps.devices.authenticate({
            method: 'POST', path: c.req.path, query: new URL(c.req.url).search.slice(1), headers: c.req.raw.headers, body: raw
        });
        const answer = (status: number, code?: string, extra?: Record<string, unknown>) => {
            deps.log({ route: 'delivery', path: DELIVERY.path, ...(auth.ok ? { hipId: auth.hipId } : {}), status, ...(code ? { code } : {}), ms: deps.nowMs() - started });
            return code ? refuse(c, status, code, extra) : c.json({ ok: true });
        };
        if (!auth.ok) return answer(auth.status, auth.code, auth.serverTimeMs ? { serverTime: auth.serverTimeMs } : {});
        if (!deps.limiter.allow(auth.deviceId, deps.nowMs())) {
            c.header('Retry-After', '1');
            return answer(429, 'rate_limited');
        }
        const member = { kind: 'relay' as const, id: auth.clinicId };
        const plan = await deps.plans.for(member).catch(() => deps.plans.fallback(member));
        if (plan.quotas.abdmCallsPerDay <= 0) return answer(402, 'plan_required');

        let body: { url?: unknown; payload?: unknown } | null = null;
        try {
            body = JSON.parse(new TextDecoder().decode(raw));
        } catch { /* refused below */ }
        const payload = body?.payload;
        if (!isEncryptedPage(payload)) return answer(400, 'bad_request');
        const url = publicHttpsUrl(body?.url);
        if (!url) return answer(400, 'bad_address');
        return await post(url, payload, DELIVERY.timeoutMs) ? answer(200) : answer(502, 'not_delivered');
    });
}
