/**
 * Which device this browser is: its name, its keys and its clinic's join code.
 * The private keys and the join code are kept encrypted under a key the browser
 * will not hand to a page. The browser still writes that key to its profile
 * (Chromium does, in the clear), so whoever can copy the browser's files, or use
 * this browser, has them. Keep the computer's disk encrypted and locked.
 */
import { hex } from '../../shared/sealed/bytes';
import { importBoxKey, importSigningKey, newDeviceKeys } from './device-keys';
import type { KeptSession, SessionKeeper } from './screens-api';

export const DEVICE_KINDS = ['phone', 'tablet', 'computer'] as const;
export type DeviceKind = typeof DEVICE_KINDS[number];

export interface Identity {
    device: string;
    publicKeys: Uint8Array;
    signingKey: CryptoKey;
    boxKey: CryptoKey;
    /** Absent while the device still waits to be approved. */
    ticket?: string;
    /** Kept only until someone says they are saved. */
    recoveryCodes?: string[];
    /** Devices of recovery codes used here that are still to be ended. */
    usedRecoveries?: string[];
    /** The Organisation ID, kept so that it shows without the service. */
    organisation?: string;
}

interface Kept {
    device: string;
    publicKeys: Uint8Array;
    cipher: CryptoKey;
    secrets: { iv: Uint8Array; data: ArrayBuffer };
}

interface Secrets {
    signingKey: number[];
    boxKey: number[];
    ticket?: string;
    recoveryCodes?: string[];
    usedRecoveries?: string[];
    organisation?: string;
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

async function seal(kept: Pick<Kept, 'device' | 'publicKeys' | 'cipher'>, secrets: Secrets) {
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    const data = await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, kept.cipher, new TextEncoder().encode(JSON.stringify(secrets)));
    await use('readwrite', (store) => store.put({ ...kept, secrets: { iv, data } } satisfies Kept, 'identity'));
}

async function unsealed(): Promise<{ kept: Kept; secrets: Secrets } | null> {
    const kept = await use<Kept | undefined>('readonly', (store) => store.get('identity'));
    if (!kept) return null;
    const plain = await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv: kept.secrets.iv }, kept.cipher, kept.secrets.data);
    return { kept, secrets: JSON.parse(new TextDecoder().decode(plain)) };
}

export async function loadIdentity(): Promise<Identity | null> {
    const found = await unsealed();
    if (!found) return null;
    const { kept: { device, publicKeys }, secrets: { signingKey, boxKey, ticket, recoveryCodes, usedRecoveries, organisation } } = found;
    return {
        device, publicKeys, ticket, recoveryCodes, usedRecoveries, organisation,
        signingKey: await importSigningKey(new Uint8Array(signingKey)),
        boxKey: await importBoxKey(new Uint8Array(boxKey))
    };
}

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
    const keep = async (details: Details = {}) => seal(
        { device, publicKeys: keys.publicKeys, cipher: await globalThis.crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']) },
        { signingKey: [...signing], boxKey: [...box], ...details });
    return { identity, keep };
}

/** Changes what is kept beside the keys. */
export async function updateIdentity(details: Details) {
    const found = await unsealed();
    if (!found) throw new Error('This browser is not a device yet');
    const { device, publicKeys, cipher } = found.kept;
    await seal({ device, publicKeys, cipher }, { ...found.secrets, ...details });
}

export async function forgetIdentity() {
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
