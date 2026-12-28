import type { DeviceAuthenticator } from '@nalamdesk/cloud-shared';
import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { RelayLogEntry, RelayLogger } from './log.js';
import type { WakeLedger, Waker } from './ports.js';
import { phoneId, readEndpoint } from './wake.js';

export interface WakeRouteDeps {
    waker: Waker;
    ledger: WakeLedger;
}

/**
 * Phones that ask to be woken for mail, for the facility whose pairing signs:
 *   GET  /device/wake        { key } to subscribe with
 *   POST /device/wake        { endpoint } from the browser; sent again each time a page opens
 *   POST /device/wake/stop   { endpoint }
 */
export function registerWakeRoutes(app: Hono, { waker, ledger }: WakeRouteDeps, ctx: {
    devices: DeviceAuthenticator;
    log: RelayLogger;
    nowMs: () => number;
}): void {
    const refuse = (c: Context, status: number, code: string, extra: Record<string, unknown> = {}) => c.json({ error: code, ...extra }, status as 400);
    const small = bodyLimit({ maxSize: 4 * 1024, onError: (c) => refuse(c, 413, 'body_too_large') });

    const answer = (path: string, work: (c: Context, deviceId: string, body: any) => Promise<{ status: number; code?: string; body?: object }>) => async (c: Context) => {
        const started = ctx.nowMs();
        const raw = new Uint8Array(await c.req.arrayBuffer());
        const auth = await ctx.devices.authenticate({
            method: c.req.method, path: c.req.path, query: new URL(c.req.url).search.slice(1), headers: c.req.raw.headers, body: raw
        });
        const done = (entry: Omit<RelayLogEntry, 'ms' | 'route' | 'path'>) => ctx.log({ route: 'device', path, ...entry, ms: ctx.nowMs() - started });
        if (!auth.ok) {
            done({ status: auth.status, code: auth.code });
            return refuse(c, auth.status, auth.code, auth.serverTimeMs ? { serverTime: auth.serverTimeMs } : {});
        }
        let body: unknown = null;
        try {
            body = raw.length ? JSON.parse(new TextDecoder().decode(raw)) : null;
        } catch { /* refused below */ }
        const result = await work(c, auth.deviceId, body).catch(() => ({ status: 503, code: 'wake_unavailable', body: undefined }));
        done({ hipId: auth.hipId, status: result.status, code: result.code });
        if (result.code) return refuse(c, result.status, result.code);
        return result.body ? c.json(result.body) : c.body(null, 204);
    };

    app.get('/device/wake', small, answer('/device/wake', async () => ({ status: 200, body: { key: await waker.publicKey() } })));

    app.post('/device/wake', small, answer('/device/wake', async (_c, deviceId, body) => {
        const endpoint = readEndpoint(body?.endpoint);
        if (!endpoint) return { status: 400, code: 'bad_endpoint' };
        return await ledger.add(deviceId, { id: phoneId(endpoint), endpoint }) ? { status: 204 } : { status: 409, code: 'too_many_phones' };
    }));

    app.post('/device/wake/stop', small, answer('/device/wake/stop', async (_c, deviceId, body) => {
        const endpoint = readEndpoint(body?.endpoint);
        if (!endpoint) return { status: 400, code: 'bad_endpoint' };
        await ledger.remove(deviceId, phoneId(endpoint));
        return { status: 204 };
    }));
}
