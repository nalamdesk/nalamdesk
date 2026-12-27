/**
 * Saves made without internet, as a device keeps them until they are joined:
 * the changed rows, and what was asked for, sealed with the clinic's key.
 */
import { concatBytes } from '../../shared/sealed/bytes';

export interface Change {
    changeset: Uint8Array;
    /** When, by this device's clock. */
    at: string;
    userId: number | null;
    method: string | null;
    details: string | null;
}

export interface Waiting {
    /** Which clinic key sealed it. */
    epoch: number;
    iv: Uint8Array;
    sealed: Uint8Array;
    /** Holds nothing anyone entered, only a note of a sign-in, so staff are not told of it. */
    quiet?: boolean;
    /**
     * Hashes of entries that were sent and never answered, and held this save.
     * If one turns up in the history, this save is in the records already.
     */
    instead: string[];
}

export async function sealWaiting(key: CryptoKey, epoch: number, change: Change, instead: string[] = []): Promise<Waiting> {
    const { changeset, ...rest } = change;
    const head = new TextEncoder().encode(JSON.stringify(rest));
    const length = new Uint8Array(4);
    new DataView(length.buffer).setUint32(0, head.length);
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    const sealed = new Uint8Array(await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, concatBytes([length, head, changeset])));
    return { epoch, iv, sealed, instead };
}

export async function openWaiting(key: CryptoKey, waiting: Waiting): Promise<Change> {
    const plain = new Uint8Array(await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv: waiting.iv }, key, waiting.sealed));
    const length = new DataView(plain.buffer, plain.byteOffset).getUint32(0);
    const rest = JSON.parse(new TextDecoder().decode(plain.subarray(4, 4 + length)));
    return { ...rest, changeset: plain.slice(4 + length) };
}
