/**
 * What the desktop app needs to be one of a sealed clinic's devices: the pages
 * it ships with, served from its own address, and requests under /v1/ passed to
 * the service. No Electron imports, so that plain Node can test it.
 */
import { readFile, stat } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { headersFor } from '../../shared/sealed/page-headers';

export const SEALED_SCHEME = 'nalamdesk-sealed';
export const SEALED_ORIGIN = `${SEALED_SCHEME}://app`;

const OCTETS = 'application/octet-stream';
const BAD_SERVICE = 'NALAMDESK_SEALED_SERVICE must be an https address';
const TYPES: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.wasm': 'application/wasm',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.webp': 'image/webp',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
    '.json': 'application/json; charset=utf-8',
    '.webmanifest': 'application/manifest+json; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.xml': 'application/xml; charset=utf-8',
    '.map': 'application/json; charset=utf-8'
};

/**
 * The service this computer's sealed records are kept with, or null to start NalamDesk as usual.
 * `carried` is whether this installed app was built with the sealed pages.
 */
export function sealedService(env: NodeJS.ProcessEnv, packaged: boolean, carried = false): string | null {
    const service = env['NALAMDESK_SEALED_SERVICE'];
    if ((packaged && !carried) || env['NALAMDESK_SEALED_RECORDS'] !== '1' || !service) return null;
    const origin = serviceOrigin(service);
    if (!origin) throw new Error(BAD_SERVICE);
    return origin;
}

/** The origin of an address a service may be at: https, or http on this computer only. */
export function serviceOrigin(address: string): string | null {
    let url: URL;
    try {
        url = new URL(address);
    } catch {
        return null;
    }
    const local = url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
    return url.protocol === 'https:' || local ? url.origin : null;
}

export interface SealedFiles {
    service: string;
    webRoot: string;
    fetch: typeof globalThis.fetch;
    /**
     * Fires when the page now showing goes. Electron does not abort what that page asked for,
     * and a live stream left behind would hold one of the six connections to the service for good.
     */
    pageGone?: () => AbortSignal;
}

export function sealedHandler({ service, webRoot, fetch: send, pageGone }: SealedFiles): (request: Request) => Promise<Response> {
    const root = resolve(webRoot);
    return async (request) => {
        const url = new URL(request.url);
        if (url.host !== 'app') return notFound();
        if (url.pathname.startsWith('/v1/')) return forward(request, url, service, send, pageGone);
        if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 });
        return serve(request, url, root);
    };
}

/** `AbortSignal.any`, which the types this is compiled with do not know yet. */
const anyOf = (signals: AbortSignal[]) => (AbortSignal as unknown as { any(all: AbortSignal[]): AbortSignal }).any(signals);

async function forward(request: Request, url: URL, service: string, send: typeof globalThis.fetch, pageGone?: () => AbortSignal): Promise<Response> {
    // Only the two headers the service reads are sent on.
    const headers = new Headers();
    for (const name of ['authorization', 'content-type']) {
        const value = request.headers.get(name);
        if (value !== null) headers.set(name, value);
    }
    const signal = pageGone ? anyOf([request.signal, pageGone()]) : request.signal;
    const init: RequestInit = { method: request.method, headers, redirect: 'error', signal };
    if (request.method !== 'GET' && request.method !== 'HEAD') init.body = await request.arrayBuffer();
    let answer: Response;
    try {
        answer = await send(service + url.pathname + url.search, init);
    } catch {
        // The page must see a lost connection as one.
        return Response.error();
    }
    // The stream is handed through as it is: the live one stays open for hours.
    return new Response(answer.status === 204 || answer.status === 304 ? null : answer.body, {
        status: answer.status,
        headers: { 'content-type': answer.headers.get('content-type') || OCTETS, 'cache-control': 'no-store' }
    });
}

async function serve(request: Request, url: URL, root: string): Promise<Response> {
    try {
        // A folder's address serves its page, as the service does: the screens' router
        // leaves `/screens/` behind, and a reload asks for exactly that.
        const path = url.pathname.length > 1 && url.pathname.endsWith('/') ? `${url.pathname}index.html` : url.pathname;
        const file = resolve(root, '.' + decodeURIComponent(path));
        const within = relative(root, file);
        if (!within || within === '..' || within.startsWith('..' + sep) || isAbsolute(within)) return notFound();
        if (!(await stat(file)).isFile()) return notFound();
        const headers = { 'content-type': TYPES[extname(file).toLowerCase()] ?? OCTETS, ...headersFor(within) };
        return new Response(request.method === 'HEAD' ? null : new Uint8Array(await readFile(file)), { headers });
    } catch {
        return notFound();
    }
}

const notFound = () => new Response(null, { status: 404 });
