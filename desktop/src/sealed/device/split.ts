/**
 * What opens the records on this device, locked with a key in two halves: one
 * is kept here, and the service gives the other each time (`JournalClient.half`)
 * until the device is removed. Neither says anything of the key alone, so the
 * service cannot open a device's copy, and a removed device no longer can.
 */
import { concatBytes } from '../../shared/sealed/bytes';

export const HALF_BYTES = 32;
const LABEL = new TextEncoder().encode('nalamdesk split key v1');

export interface Locked {
    iv: Uint8Array;
    data: ArrayBuffer;
}

export const newHalf = () => globalThis.crypto.getRandomValues(new Uint8Array(HALF_BYTES));

/** The key itself is never kept, and cannot be read out again. */
export async function joinHalves(own: Uint8Array, theirs: Uint8Array): Promise<CryptoKey> {
    if (own.length !== HALF_BYTES || theirs.length !== HALF_BYTES) throw new Error('That is not half of a key');
    const whole = await globalThis.crypto.subtle.importKey('raw', concatBytes([own, theirs]) as BufferSource, 'HKDF', false, ['deriveKey']);
    return globalThis.crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: LABEL },
        whole, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

export async function lock(key: CryptoKey, secrets: object): Promise<Locked> {
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    return { iv, data: await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(secrets))) };
}

export async function unlock<T>(key: CryptoKey, { iv, data }: Locked): Promise<T> {
    return JSON.parse(new TextDecoder().decode(await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv: iv as BufferSource }, key, data)));
}
