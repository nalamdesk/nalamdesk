/**
 * Keeps the sealed pages on the device, so that they open without internet.
 * Only files: the records and the saves never pass through this cache.
 */
/** Every built file, and a name for this build of them. Set by the build. */
declare const __FILES__: string[];
declare const __BUILD__: string;

const scope = self as unknown as {
    addEventListener(type: string, listener: (event: any) => void): void;
    skipWaiting(): Promise<void>;
    clients: { claim(): Promise<void> };
    location: Location;
};
const CACHE = `nalamdesk-pages-${__BUILD__}`;

scope.addEventListener('install', (event) => {
    event.waitUntil(caches.open(CACHE)
        .then((cache) => cache.addAll(__FILES__))
        .then(() => scope.skipWaiting()));
});

scope.addEventListener('activate', (event) => {
    event.waitUntil(caches.keys()
        .then((names) => Promise.all(names.filter((name) => name !== CACHE).map((name) => caches.delete(name))))
        .then(() => scope.clients.claim()));
});

// The network first, so that a reload still brings the newest code.
scope.addEventListener('fetch', (event) => {
    const request: Request = event.request;
    const url = new URL(request.url);
    if (request.method !== 'GET' || url.origin !== scope.location.origin) return;
    const file = url.pathname.endsWith('/') ? `${url.pathname}index.html` : url.pathname;
    if (!__FILES__.includes(file)) return;
    event.respondWith(fetch(request).catch(async () => (await caches.match(file, { cacheName: CACHE })) ?? Response.error()));
});
