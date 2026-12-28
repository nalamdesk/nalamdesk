import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { sealedHandler, sealedService, SEALED_ORIGIN } from './shell';

describe('the sealed switch', () => {
    const on = { NALAMDESK_SEALED_RECORDS: '1', NALAMDESK_SEALED_SERVICE: 'https://records.example.in/x' };

    it('leaves NalamDesk as it is unless both are set', () => {
        expect(sealedService({}, false)).toBeNull();
        expect(sealedService({ ...on, NALAMDESK_SEALED_RECORDS: '0' }, false)).toBeNull();
        expect(sealedService({ NALAMDESK_SEALED_RECORDS: '1' }, false)).toBeNull();
        expect(sealedService(on, true)).toBeNull();
        expect(sealedService(on, false)).toBe('https://records.example.in');
    });

    it('switches an installed app only if it was built for hosted organisations', () => {
        expect(sealedService(on, true, false)).toBeNull();
        expect(sealedService(on, true, true)).toBe('https://records.example.in');
        expect(sealedService({}, true, true)).toBeNull();
    });

    it('takes plain http only from this computer', () => {
        expect(sealedService({ ...on, NALAMDESK_SEALED_SERVICE: 'http://localhost:3900' }, false)).toBe('http://localhost:3900');
        for (const address of ['http://records.example.in', 'http://localhost.example', 'not a url']) {
            expect(() => sealedService({ ...on, NALAMDESK_SEALED_SERVICE: address }, false)).toThrow('https address');
        }
    });
});

describe('the sealed address', () => {
    let root: string;
    const sent: Array<{ url: string; init: RequestInit }> = [];
    let answer: () => Promise<Response> = async () => new Response('kept', { status: 201 });
    let handle: ReturnType<typeof sealedHandler>;
    let page = new AbortController();

    beforeAll(async () => {
        root = await fs.mkdtemp(path.join(os.tmpdir(), 'sealed-shell-'));
        await fs.mkdir(path.join(root, 'web'));
        await fs.writeFile(path.join(root, 'web', 'app.html'), '<!doctype html>');
        await fs.mkdir(path.join(root, 'web', 'screens'));
        await fs.writeFile(path.join(root, 'web', 'screens', 'index.html'), '<!doctype html>');
        await fs.writeFile(path.join(root, 'secret.txt'), 'not for the page');
        handle = sealedHandler({
            service: 'https://records.example.in', webRoot: path.join(root, 'web'),
            fetch: vi.fn(async (url: any, init: any) => { sent.push({ url, init }); return answer(); }) as typeof fetch,
            pageGone: () => page.signal
        });
    });

    afterAll(() => fs.rm(root, { recursive: true, force: true }));

    const get = (target: string, init?: RequestInit) => handle(new Request(SEALED_ORIGIN + target, init));

    it('serves the pages it ships with, and nothing outside them', async () => {
        const page = await get('/app.html');
        expect(page.headers.get('content-type')).toContain('text/html');
        expect(page.headers.get('content-security-policy')).toContain("default-src 'self'");
        for (const target of ['/missing.js', '/', '/%2e%2e%2fsecret.txt', '/%E0%A4%A']) expect((await get(target)).status).toBe(404);
        expect((await get('/app.html', { method: 'POST' })).status).toBe(405);
        expect((await handle(new Request('nalamdesk-sealed://elsewhere/app.html'))).status).toBe(404);
        expect(sent).toHaveLength(0);
    });

    it('lets the screens, and only them, style themselves inline', async () => {
        const inline = "style-src 'self' 'unsafe-inline'";
        expect((await get('/screens/index.html')).headers.get('content-security-policy')).toContain(inline);
        const sealedPage = (await get('/app.html')).headers.get('content-security-policy');
        expect(sealedPage).not.toContain('unsafe-inline');
        expect(sealedPage).toContain("base-uri 'none'");
        expect((await get('/screens/index.html')).headers.get('content-security-policy')).toContain("base-uri 'self'");
    });

    it('serves the screens again where a reload asks for them', async () => {
        // The router turns `/screens/index.html#/dashboard` into `/screens/#/dashboard`.
        const page = await get('/screens/');
        expect(page.status).toBe(200);
        expect(page.headers.get('content-security-policy')).toContain("base-uri 'self'");
    });

    it('passes requests to the service with only what it reads', async () => {
        const reply = await get('/v1/clinics/c1/entries?after=7', {
            method: 'POST', body: new Uint8Array([1, 2]),
            headers: { authorization: 'Device x', 'content-type': 'application/octet-stream', cookie: 'no' }
        });
        expect(reply.status).toBe(201);
        expect(await reply.text()).toBe('kept');
        expect(sent[0].url).toBe('https://records.example.in/v1/clinics/c1/entries?after=7');
        expect([...new Headers(sent[0].init.headers).keys()]).toEqual(['authorization', 'content-type']);
        expect(new Uint8Array(sent[0].init.body as ArrayBuffer)).toEqual(new Uint8Array([1, 2]));
    });

    it('gives up what a page asked for once that page is gone', async () => {
        await get('/v1/clinics/c1/live?after=1');
        const { signal } = sent.at(-1)!.init;
        expect(signal!.aborted).toBe(false);
        page.abort();
        expect(signal!.aborted).toBe(true);
        // The next page's requests are its own.
        page = new AbortController();
        await get('/v1/clinics/c1/live?after=1');
        expect(sent.at(-1)!.init.signal!.aborted).toBe(false);
    });

    it('reports a lost connection as one', async () => {
        answer = async () => { throw new TypeError('offline'); };
        expect((await get('/v1/recovery/abc')).type).toBe('error');
    });
});
