/**
 * Which device this browser is: its name, its keys and its clinic's join code.
 * The private keys and the join code are kept encrypted under a key the browser
 * will not hand to a page. The browser still writes that key to its profile
 * (Chromium does, in the clear), so whoever can copy the browser's files, or use
 * this browser, has them. Keep the computer's disk encrypted and locked.
 *
 * What opens the records, that is the join code and the key that later clinic
 * keys are sealed to, is locked a second time, with a key of which the service
 * holds half (`split.ts`). So once a device is removed, its copy stays shut.
 */
import { hex } from '../../shared/sealed/bytes';
import { importBoxKey, importSigningKey, newDeviceKeys } from './device-keys';
import { JournalClient, Unreachable } from './journal-client';
import type { KeptSession, SessionKeeper } from './screens-api';
import { joinHalves, lock, Locked, newHalf, unlock } from './split';
import { decodeTicket } from '../../shared/sealed/ticket';

export const DEVICE_KINDS = ['phone', 'tablet', 'computer'] as const;
export type DeviceKind = typeof DEVICE_KINDS[number];

/** What is known without the service's half. */
export interface Member {
    device: string;
    publicKeys: Uint8Array;
    signingKey: CryptoKey;
    /** Absent while the device belongs to no organisation. */
    clinic?: string;
    /** The Organisation ID, kept so that it shows without the service. */
    organisation?: string;
}

export interface Identity extends Member {
    boxKey: CryptoKey;
    /** Absent while the device still waits to be approved. */
    ticket?: string;
    /** Kept only until someone says they are saved. */
    recoveryCodes?: string[];
    /** Devices of recovery codes used here that are still to be ended. */
    usedRecoveries?: string[];
}

interface Kept {
    device: string;
    publicKeys: Uint8Array;
    cipher: CryptoKey;
    /** `Secrets`, under `cipher`. */
    secrets: Locked;
    /** `Shut`, under the key in two halves. Until the first opening it is among the secrets. */
    shut?: Locked;
}

interface Shut {
    boxKey: number[];
    ticket?: string;
    recoveryCodes?: string[];
    usedRecoveries?: string[];
}

interface Secrets extends Partial<Shut> {
    signingKey: number[];
    clinic?: string;
    organisation?: string;
    /** This device's half. */
    half?: number[];
    /** The service's, kept for a while by a build whose pages open without it. */
    lent?: { half: number[]; until: number };
}

const NAME = 'nalamdesk-sealed-device';

const wanted = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
});

async function database(): Promise<IDBDatabase> {
    const opening = indexedDB.open(NAME, 1);
    opening.onupgradeneeded = () => { opening.result.createObjectStore('me'); };
    return wanted(opening);
}

async function use<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await database();
    try {
        const transaction = db.transaction('me', mode);
        const finished = new Promise<void>((resolve, reject) => {
            transaction.oncomplete = () => resolve();
            transaction.onerror = transaction.onabort = () => reject(transaction.error);
        });
        const result = await wanted(work(transaction.objectStore('me')));
        await finished;
        return result;
    } finally {
        db.close();
    }
}

const put = (kept: Kept) => use('readwrite', (store) => store.put(kept, 'identity'));

/** Writes over what was read, unless another tab has written since. */
async function replace(before: Kept, after: Kept): Promise<boolean> {
    let same = false;
    await use('readwrite', (store) => {
        const now: IDBRequest<Kept | undefined> = store.get('identity');
        now.addEventListener('success', () => {
            // Every write is locked afresh, with an iv of its own.
            same = !!now.result && hex(now.result.secrets.iv) === hex(before.secrets.iv);
            if (same) store.put(after, 'identity');
        });
        return now;
    });
    return same;
}

async function read(): Promise<{ kept: Kept; secrets: Secrets } | null> {
    const kept = await use<Kept | undefined>('readonly', (store) => store.get('identity'));
    return kept ? { kept, secrets: await unlock<Secrets>(kept.cipher, kept.secrets) } : null;
}

const clinicOf = ({ clinic, ticket }: Secrets) => clinic ?? (ticket && decodeTicket(ticket).clinic);

/** Who this browser is, which it can say without the service. */
export async function whoAmI(): Promise<Member | null> {
    const found = await read();
    if (!found) return null;
    const { kept: { device, publicKeys }, secrets } = found;
    return { device, publicKeys, clinic: clinicOf(secrets), organisation: secrets.organisation, signingKey: await importSigningKey(new Uint8Array(secrets.signingKey)) };
}

/** How long a page may open without the service, where that is built in. */
const LENT_MS = 3 * 24 * 60 * 60 * 1000;

export interface HalfFrom {
    origin: string;
    /** For a build whose pages open without the service. */
    keep?: boolean;
}

/** The whole key, for as long as this page or worker lives. */
let whole: { device: string; key: CryptoKey } | null = null;
let from: HalfFrom | null = null;

/** Joins the key, with the half the service gives. Refused with 403 once the device is removed. */
async function join(me: Member, own: Uint8Array, secrets: Secrets) {
    const { origin, keep } = from!;
    let theirs: Uint8Array;
    try {
        theirs = await new JournalClient({ origin, clinic: me.clinic!, device: me.device, signingKey: me.signingKey }).half(me.publicKeys);
        secrets.lent = keep ? { half: [...theirs], until: Date.now() + LENT_MS } : undefined;
    } catch (error) {
        if (!(error instanceof Unreachable) || !keep || !secrets.lent || Date.now() > secrets.lent.until) throw error;
        theirs = new Uint8Array(secrets.lent.half);
    }
    whole = { device: me.device, key: await joinHalves(own, theirs) };
}

/** What only the whole key opens. A device from before keys were split is split here. */
async function open({ kept, secrets }: { kept: Kept; secrets: Secrets }): Promise<Shut> {
    const me = (await whoAmI())!;
    if (!me.clinic) return secrets as Shut;
    if (kept.shut) {
        if (whole?.device === me.device) {
            // Another tab may have split it at the same moment, with a half of its own.
            const shut = await unlock<Shut>(whole.key, kept.shut).catch(() => null);
            if (shut) return shut;
        }
        await join(me, new Uint8Array(secrets.half!), secrets);
        const shut = await unlock<Shut>(whole!.key, kept.shut);
        if (from!.keep) await replace(kept, await split(kept, secrets, shut));
        return shut;
    }
    const half = newHalf();
    try {
        await join(me, half, secrets);
    } catch (error) {
        // Nothing is shut yet: next time will do.
        if (error instanceof Unreachable) return secrets as Shut;
        throw error;
    }
    // Another tab that was first has chosen the half: go on with that one.
    if (await replace(kept, await split(kept, { ...secrets, clinic: me.clinic, half: [...half] }, secrets as Shut))) return secrets as Shut;
    const now = await read();
    if (!now) throw new Error('This browser is not a device any more');
    return open(now);
}

/** All that is kept, opened with the service's half. */
export async function loadIdentity(service: HalfFrom): Promise<Identity | null> {
    from = service;
    const found = await read();
    if (!found) return null;
    const { boxKey, ticket, recoveryCodes, usedRecoveries } = await open(found);
    return { ...(await whoAmI())!, ticket, recoveryCodes, usedRecoveries, boxKey: await importBoxKey(new Uint8Array(boxKey)) };
}

/** Keeps the two parts apart, each under its key. */
async function split({ device, publicKeys }: Kept, secrets: Secrets, { boxKey, ticket, recoveryCodes, usedRecoveries }: Shut): Promise<Kept> {
    const { signingKey, clinic, organisation, half, lent } = secrets;
    // A new key each time, so that none that is left opens what was kept before keys were split.
    const cipher = await newCipher();
    return {
        device, publicKeys, cipher,
        secrets: await lock(cipher, { signingKey, clinic, organisation, half, lent } satisfies Secrets),
        shut: await lock(whole!.key, { boxKey, ticket, recoveryCodes, usedRecoveries } satisfies Shut)
    };
}

const newCipher = () => globalThis.crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);

type Details = Pick<Identity, 'ticket' | 'recoveryCodes' | 'usedRecoveries' | 'organisation'>;

/** New keys and a name for this browser. Nothing is kept until `keepIdentity`. */
export async function newIdentity(kind: DeviceKind) {
    if (!DEVICE_KINDS.includes(kind)) throw new Error('Choose what kind of device this is');
    const keys = await newDeviceKeys(true);
    const exported = async (key: CryptoKey) => new Uint8Array(await globalThis.crypto.subtle.exportKey('pkcs8', key));
    const signing = await exported(keys.signingKey);
    const box = await exported(keys.boxKey);
    // The service sees this name, so it says what the device is and no more.
    const device = `${kind}-${hex(globalThis.crypto.getRandomValues(new Uint8Array(3)))}`;
    const identity: Identity = {
        device, publicKeys: keys.publicKeys,
        signingKey: await importSigningKey(signing), boxKey: await importBoxKey(box)
    };
    /** Before the service is asked for its half, so that an answer that is lost loses no keys. The first opening splits them. */
    const keep = async (details: Details = {}) => {
        const cipher = await newCipher();
        whole = null;
        await put({ device, publicKeys: keys.publicKeys, cipher, secrets: await lock(cipher, { signingKey: [...signing], boxKey: [...box], ...details } satisfies Secrets) });
    };
    return { identity, keep };
}

/** Changes what is kept beside the keys, once `loadIdentity` has been called. */
export async function updateIdentity({ organisation, ...details }: Details) {
    let kept: Kept, after: Kept;
    // Again from the start if this split it just now, or another tab wrote meanwhile.
    do {
        const found = await read();
        if (!found || !from) throw new Error('This browser is not a device yet');
        kept = found.kept;
        const shut = { ...await open(found), ...details };
        const secrets = { ...found.secrets, organisation: organisation ?? found.secrets.organisation };
        after = kept.shut ? await split(kept, secrets, shut)
            // Not split yet, for want of the service.
            : { ...kept, secrets: await lock(kept.cipher, { ...secrets, ...shut } satisfies Secrets) };
    } while (!await replace(kept, after));
}

export async function forgetIdentity() {
    whole = null;
    await sessionKeeper.save(null);
    await use('readwrite', (store) => store.delete('identity'));
}

/** Who was signed in to the screens, so that reloading the page does not sign them out. */
export const sessionKeeper: SessionKeeper = {
    load: async () => await use<KeptSession | undefined>('readonly', (store) => store.get('session')) ?? null,
    save: async (kept) => {
        await use('readwrite', (store) => (kept ? store.put(kept, 'session') : store.delete('session')) as IDBRequest<unknown>);
    }
};
