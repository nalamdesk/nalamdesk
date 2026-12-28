/**
 * The pages' service worker. It answers ABDM on a phone that was asked to, while
 * no page is open (`worker/answer.ts`). Where the build says so it also keeps
 * the pages, so that they open without internet. Only files: the records and
 * the saves never pass through that cache.
 */
import type { Woken } from '../worker/answer';
import { MAIL } from '../screens/waking';

/** Every built file, and a name for this build of them. Set by the build. */
declare const __FILES__: string[];
declare const __BUILD__: string;
declare const __SEALED_OFFLINE__: boolean;

interface WindowPage { visibilityState: string; postMessage(message: unknown): void; focus(): Promise<unknown> }
const scope = self as unknown as {
    addEventListener(type: string, listener: (event: any) => void): void;
    importScripts(...urls: string[]): void;
    skipWaiting(): Promise<void>;
    clients: { claim(): Promise<void>; matchAll(options: object): Promise<WindowPage[]>; openWindow(url: string): Promise<unknown> };
    registration: ServiceWorkerRegistration;
    location: Location;
    nalamdeskAnswer?: () => Promise<Woken>;
};
const CACHE = `nalamdesk-pages-${__BUILD__}`;
/** Two megabytes, so not read each time the browser starts this worker; it is kept from the installing on. */
const ANSWER = `/answer.js?${__BUILD__}`;

scope.addEventListener('install', (event) => {
    scope.importScripts(ANSWER);
    event.waitUntil((__SEALED_OFFLINE__ ? caches.open(CACHE).then((cache) => cache.addAll(__FILES__)) : Promise.resolve())
        .then(() => scope.skipWaiting()));
});

scope.addEventListener('activate', (event) => {
    event.waitUntil(caches.keys()
        .then((names) => Promise.all(names.filter((name) => name !== CACHE).map((name) => caches.delete(name))))
        .then(() => scope.clients.claim()));
});

if (__SEALED_OFFLINE__) {
    // The network first, so that a reload still brings the newest code.
    scope.addEventListener('fetch', (event) => {
        const request: Request = event.request;
        const url = new URL(request.url);
        if (request.method !== 'GET' || url.origin !== scope.location.origin) return;
        const file = url.pathname.endsWith('/') ? `${url.pathname}index.html` : url.pathname;
        if (!__FILES__.includes(file)) return;
        event.respondWith(fetch(request).catch(async () => (await caches.match(file, { cacheName: CACHE })) ?? Response.error()));
    });
}

const pages = () => scope.clients.matchAll({ type: 'window', includeUncontrolled: true });

/** Browsers ask that each push be shown. It says nothing of a patient: a phone's lock screen is there for all to read. */
async function show(body: string) {
    if ((await pages()).some((page) => page.visibilityState === 'visible')) return;
    // Each takes the last one's place, without a sound.
    await scope.registration.showNotification('NalamDesk', { body, tag: 'abdm', silent: true, icon: '/logo.png' });
}

let answering: Promise<void> | null = null;
let again = false;

async function answer() {
    let woken: Woken;
    try {
        if (!scope.nalamdeskAnswer) scope.importScripts(ANSWER);
        woken = await scope.nalamdeskAnswer!();
    } catch (error) {
        console.warn('[sealed] ABDM was not answered', error);
        await show('ABDM is waiting for an answer. Open NalamDesk to send it.');
        return;
    }
    if (woken === 'removed') {
        await (await scope.registration.pushManager.getSubscription())?.unsubscribe();
        await show('This phone no longer belongs to the organisation, so it has stopped answering ABDM.');
        return;
    }
    if (woken === 'page') for (const page of await pages()) page.postMessage(MAIL);
    await show('Answered a request from ABDM.');
}

scope.addEventListener('push', (event) => {
    // One that comes meanwhile may be for mail that has been looked past already.
    again = true;
    answering ??= (async () => {
        while (again) {
            again = false;
            await answer();
        }
    })().finally(() => { answering = null; });
    event.waitUntil(answering);
});

scope.addEventListener('notificationclick', (event) => {
    event.notification.close();
    event.waitUntil(pages().then((open) => open.length ? open[0].focus() : scope.clients.openWindow('/app.html')));
});
