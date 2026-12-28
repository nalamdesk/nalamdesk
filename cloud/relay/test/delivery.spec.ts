import { describe, expect, it, vi } from 'vitest';
import { isPublicAddress, publicHttpsUrl, publicLookup, publicPost } from '../src/publicPost.js';
import { harness, plansWith } from './helpers.js';

const URL_ = 'https://hiu.example.in/data/push';
const page = (content = 'c2VhbGVk') => JSON.stringify({
    transactionId: 't-1', pageNumber: 1, pageCount: 1,
    entries: [{ content, media: 'application/fhir+json', checksum: 'x', careContextReference: 'v-1' }],
    keyMaterial: { cryptoAlg: 'ECDH', curve: 'Curve25519', dhPublicKey: { keyValue: 'a2V5' }, nonce: 'bm9uY2U=' }
});
const send = (app: any, body: unknown) => app.request('/hip/deliver', { method: 'POST', body: JSON.stringify(body) });

describe('delivering records a browser encrypted', () => {
    it('passes the page on unchanged, and logs neither it nor the address', async () => {
        const postPublic = vi.fn(async () => true);
        const h = await harness({ postPublic });
        const response = await send(h.app, { url: URL_, payload: page() });
        expect(response.status).toBe(200);
        expect(postPublic).toHaveBeenCalledWith(URL_, page(), expect.any(Number));
        expect(JSON.stringify(h.logs)).not.toMatch(/example|c2VhbGVk|t-1/);
        expect(h.logs).toMatchObject([{ route: 'delivery', status: 200 }]);
    });

    it('says when the requester did not take it', async () => {
        const h = await harness({ postPublic: async () => false });
        expect((await send(h.app, { url: URL_, payload: page() })).status).toBe(502);
    });

    it('refuses what is not encrypted, and any address that is not a public HTTPS one', async () => {
        const postPublic = vi.fn(async () => true);
        const h = await harness({ postPublic, abdmLimiter: { allow: () => true } });
        for (const payload of [undefined, 'text', '{}', page('{"resourceType":"Bundle"}'), page(''), [page()]]) {
            expect((await send(h.app, { url: URL_, payload })).status).toBe(400);
        }
        for (const url of ['http://hiu.example.in/x', 'https://127.0.0.1/x', 'https://localhost/x', 'https://[::1]/x', 'https://u:p@hiu.example.in/', 5]) {
            expect(await (await send(h.app, { url, payload: page() })).json()).toEqual({ error: 'bad_address' });
        }
        expect(postPublic).not.toHaveBeenCalled();
    });

    it('needs a paired device, a plan with ABDM, and a reasonable pace', async () => {
        const postPublic = vi.fn(async () => true);
        const signedOut = await harness({ postPublic });
        signedOut.setAuth({ ok: false, status: 401, code: 'bad_signature' });
        expect((await send(signedOut.app, { url: URL_, payload: page() })).status).toBe(401);
        const free = await harness({ postPublic, plans: plansWith(null, 'free') });
        expect((await send(free.app, { url: URL_, payload: page() })).status).toBe(402);
        const busy = await harness({ postPublic, abdmLimiter: { allow: () => false } });
        expect((await send(busy.app, { url: URL_, payload: page() })).status).toBe(429);
        expect(postPublic).not.toHaveBeenCalled();
    });

    it('connects only to public addresses, with the answer it checked', async () => {
        for (const address of ['10.0.0.1', '169.254.169.254', '127.0.0.1', '::1', '::ffff:10.0.0.1', '64:ff9b::a00:1', '64:ff9b:1:a00:1::', '::ffff:0:a00:1', '::ffff:a00:1', '2001::1', '2002:a00:1::', 'fd00::1', 'nonsense']) {
            expect(isPublicAddress(address), address).toBe(false);
        }
        expect(isPublicAddress('13.232.0.1')).toBe(true);
        expect(isPublicAddress('2406:da1a::1')).toBe(true);
        expect(publicHttpsUrl(URL_)).toBe(URL_);
        const lookup = publicLookup((_host, callback) => callback(null, [{ address: '13.232.0.1', family: 4 }, { address: '10.0.0.1', family: 4 }]));
        const error = await new Promise<any>((resolve) => lookup('hiu.example.in', { all: true }, (refused) => resolve(refused)));
        expect(error.code).toBe('ENOTPUBLIC');
        expect(await publicPost(URL_, '{}', 2000, lookup)).toBe(false);
    });
});

describe('calls from the hosted app in a browser', () => {
    const origin = 'https://sealed.example.in';
    const ask = (app: any, path: string, from: string) => app.request(path, {
        method: 'OPTIONS', headers: { origin: from, 'access-control-request-method': 'POST', 'access-control-request-headers': 'x-nd-signature' }
    });

    it('are allowed from its own address only', async () => {
        const h = await harness({ webOrigins: [origin] });
        for (const path of ['/abdm/gateway/x', '/inbox', '/inbox/ack', '/hip/deliver', '/pairing/request', '/pairing/activate', '/device/rotate-key']) {
            const response = await ask(h.app, path, origin);
            expect(response.headers.get('access-control-allow-origin'), path).toBe(origin);
            expect(response.headers.get('access-control-allow-headers')).toContain('x-nd-signature');
            expect(response.headers.get('access-control-allow-credentials')).toBeNull();
            expect((await ask(h.app, path, 'https://other.example.in')).headers.get('access-control-allow-origin'), path).toBeNull();
        }
        // A refusal can be read too, so that the app can say what is wrong.
        h.setAuth({ ok: false, status: 401, code: 'clock_skew', serverTimeMs: 5 });
        const refused = await h.app.request('/hip/deliver', { method: 'POST', headers: { origin }, body: '{}' });
        expect(refused.headers.get('access-control-allow-origin')).toBe(origin);
    });

    it('reach neither ABDM\'s own routes nor the staff console, and nothing where no address is set', async () => {
        const h = await harness({ webOrigins: [origin] });
        for (const path of ['/api/v3/hip/patient/care-context/discover', '/hiu/data-push/abc', '/ops/api/devices', '/ops/api/requests', '/device/iot-certificate']) {
            expect((await ask(h.app, path, origin)).headers.get('access-control-allow-origin'), path).toBeNull();
        }
        const none = await harness();
        expect((await ask(none.app, '/inbox', origin)).headers.get('access-control-allow-origin')).toBeNull();
    });
});
