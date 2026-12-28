/**
 * Answers ABDM in the service worker of a phone that was woken for it, with no
 * page open: the records are opened as a page would open them, the mail that
 * waits is answered, and all of it is let go again. Loaded by `sw.ts` only then.
 */
import { noteUse } from '../device/device-use';
import { laterDisks } from '../device/browser-disks';
import { loadIdentity, whoAmI } from '../device/identity';
import { JournalClient, JournalError } from '../device/journal-client';
import { IndexedDbStore } from '../device/local-store';
import { SealedDevice } from '../device/sealed-device';
import { loadSqlite } from '../engine/load-sqlite';
import { decodeTicket } from '../../shared/sealed/ticket';
import { browserCloud } from './browser-cloud';
import { recordsName, take, WOKEN_MS, wokenName } from './hold';

/** `page`: a page has the records open, and answers. */
export type Woken = 'answered' | 'page' | 'removed';

/** So that the relay does not take a woken phone for an open page. */
const asWoken: typeof fetch = (input, init) => fetch(input, { ...init, headers: { ...init?.headers as Record<string, string>, 'x-nd-woken': '1' } });

async function answer(): Promise<Woken> {
    const member = await whoAmI();
    if (!member?.clinic) return 'removed';
    const name = recordsName(member.clinic, member.device);
    const releaseWoken = await take(navigator.locks, wokenName(name));
    const release = await take(navigator.locks, name);
    if (!release) {
        releaseWoken?.();
        return 'page';
    }
    let device: SealedDevice | null = null;
    const doing: { cloud?: ReturnType<typeof browserCloud> } = {};
    let late: ReturnType<typeof setTimeout>;
    try {
        const me = (await loadIdentity({ origin: location.origin }))!;
        const ticket = decodeTicket(me.ticket!);
        const sqlite3 = await loadSqlite(new URL('sqlite3.wasm', location.href).href);
        // It notes each read that fails, and here most are only read again. What fails for good is thrown.
        sqlite3.config.warn = () => undefined;
        device = new SealedDevice({
            sqlite3,
            signingKey: me.signingKey, boxKey: me.boxKey, clinic: ticket.clinic, device: me.device, seen: ticket.seen,
            keys: ticket.keys, devices: ticket.devices, former: ticket.former,
            journal: new JournalClient({ origin: location.origin, clinic: ticket.clinic, device: me.device, signingKey: me.signingKey }),
            store: await IndexedDbStore.open(name, await laterDisks(name))
        });
        const work = (async () => {
            const { offline } = await device!.open();
            if (offline) throw new Error('The service could not be reached');
            doing.cloud = browserCloud(device!, { fetch: asWoken });
            await doing.cloud.answerMail();
            // It was asked to do this, so it is not a forgotten device.
            await noteUse(device!);
        })();
        // Whichever is first; the other's end is nobody's to hear.
        work.catch(() => undefined);
        await Promise.race([work, new Promise((_, reject) => {
            late = setTimeout(() => reject(new Error('It took too long')), WOKEN_MS);
        })]);
        return 'answered';
    } catch (error) {
        if (error instanceof JournalError && error.status === 403) return 'removed';
        throw error;
    } finally {
        clearTimeout(late!);
        doing.cloud?.stop();
        device?.close();
        release();
        releaseWoken?.();
    }
}

(globalThis as { nalamdeskAnswer?: () => Promise<Woken> }).nalamdeskAnswer = answer;
