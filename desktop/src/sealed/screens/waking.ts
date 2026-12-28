/** Being woken when ABDM asks and no page is open, from the page's side. */
import type { Waking } from '../../shared/sealed/devices-screen';
import type { AskRecords } from './clinic-computer';

/** The service worker tells the open pages of new mail. */
export const MAIL = 'nalamdesk-mail';

const fromBase64Url = (text: string) => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (char) => char.charCodeAt(0));
const same = (one: ArrayBuffer | null | undefined, other: Uint8Array) =>
    !!one && one.byteLength === other.length && new Uint8Array(one).every((byte, i) => byte === other[i]);

const pushes = () => 'serviceWorker' in navigator && 'PushManager' in globalThis && 'Notification' in globalThis;

async function subscribe(registration: ServiceWorkerRegistration, key: string): Promise<PushSubscription> {
    const wanted = fromBase64Url(key);
    const kept = await registration.pushManager.getSubscription();
    if (kept && same(kept.options.applicationServerKey, wanted)) return kept;
    // Made for another key, which no longer wakes this phone.
    await kept?.unsubscribe();
    return registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: wanted });
}

export function waking(records: AskRecords, { offline, desktop }: { offline: boolean; desktop: boolean }) {
    // The desktop app is not a browser that can be woken.
    const supported = () => !desktop && pushes();
    /** Only once somebody wants it, unless it also keeps the pages. */
    const registered = async () => (await navigator.serviceWorker.getRegistration('/')) ?? null;

    const screen: Waking = {
        async state() {
            if (!supported()) return 'unsupported';
            if (Notification.permission === 'denied') return 'blocked';
            const kept = await (await registered())?.pushManager.getSubscription();
            if (kept) return 'on';
            return await records('wakeKey', undefined) ? 'off' : 'unpaired';
        },
        async turnOn() {
            // First, while the browser still counts the press that asked for it.
            if (await Notification.requestPermission() !== 'granted') throw new Error('Allow notifications for NalamDesk in this browser first.');
            const key = await records('wakeKey', undefined);
            if (!key) throw new Error('Pair this facility with ABDM first.');
            await navigator.serviceWorker.register('/sw.js');
            const { endpoint } = await subscribe(await navigator.serviceWorker.ready, key);
            await records('wake', { endpoint, on: true });
        },
        async turnOff() {
            const registration = await registered();
            const kept = await registration?.pushManager.getSubscription();
            if (!kept) return;
            await kept.unsubscribe();
            if (!offline) await registration!.unregister();
            // The push service says it is gone in any case, should this not arrive.
            await records('wake', { endpoint: kept.endpoint, on: false }).catch((error) => console.warn('[sealed] the relay still holds this phone', error));
        }
    };

    return {
        screen,
        /** Each time the pages open: the pairing may be new, or the address or key changed. */
        async renew(): Promise<void> {
            if (!supported()) return;
            navigator.serviceWorker.addEventListener('message', ({ data }) => {
                if (data === MAIL) void records('mail', undefined).catch((error) => console.warn('[sealed] the mail was not answered', error));
            });
            const registration = await registered();
            if (!await registration?.pushManager.getSubscription()) return;
            const key = await records('wakeKey', undefined);
            if (!key) return;
            void registration!.update().catch(() => undefined);
            const { endpoint } = await subscribe(registration!, key);
            await records('wake', { endpoint, on: true });
        }
    };
}
