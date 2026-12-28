/**
 * A copy of the database sent in parts, so that no device has to hold all of
 * it at once and only what has changed since the last copy is sent. Each part
 * is one block of the file, packed and sealed on its own. It is named by what
 * is in it, under the organisation's key: the same block has the same name in
 * the next copy, and the service can tell no more than that.
 *
 * The copy itself is a `snapshot` envelope with nothing sealed in it. Its
 * header holds the hash of the list of names, so its signature covers them,
 * and a name can only be right for the contents it was made from.
 */
import { compress, decompress, hex, SealedError } from './bytes';
import { MAX_DATABASE } from './envelope';
import { fileKey, namingKey, type Purpose } from './keys';

/** A whole number of the database's pages. */
export const BLOCK_BYTES = 1024 * 1024;
export const PART_PATTERN = /^[0-9a-f]{32}$/;
const NAME_BYTES = 16;
const NONCE = 12;
/** A block that does not pack grows by a few bytes, not by this many. */
export const MAX_PART_BYTES = BLOCK_BYTES + 64 * 1024;
export const MAX_LIST_BYTES = NAME_BYTES * Math.ceil(MAX_DATABASE / BLOCK_BYTES);

export const blocksIn = (size: number) => Math.ceil(size / BLOCK_BYTES);

export function packNames(names: string[]): Uint8Array {
    return Uint8Array.from(names.join('').match(/../g) ?? [], (pair) => parseInt(pair, 16));
}

export function unpackNames(list: Uint8Array): string[] {
    if (list.length % NAME_BYTES || list.length > MAX_LIST_BYTES) throw new SealedError('The list of parts is damaged');
    return Array.from({ length: list.length / NAME_BYTES }, (_, i) => hex(list.subarray(i * NAME_BYTES, (i + 1) * NAME_BYTES)));
}

const USE = 'parts of a copy';

/** Names, seals and opens parts under one of the organisation's keys. */
export class PartSealer {
    /** Tells the names made here from those made under another of the keys. */
    readonly mark: string;

    private constructor(private readonly key: CryptoKey, private readonly naming: CryptoKey, epoch: number) {
        this.mark = `${epoch}:`;
    }

    static async of(clinicKey: Uint8Array, purpose: Purpose): Promise<PartSealer> {
        return new PartSealer(await fileKey(clinicKey, USE, purpose), await namingKey(clinicKey, USE, purpose), purpose.epoch);
    }

    async name(block: Uint8Array): Promise<string> {
        const mac = new Uint8Array(await globalThis.crypto.subtle.sign('HMAC', this.naming, block));
        return hex(mac.subarray(0, NAME_BYTES));
    }

    async seal(name: string, block: Uint8Array): Promise<Uint8Array> {
        const nonce = globalThis.crypto.getRandomValues(new Uint8Array(NONCE));
        const sealed = await globalThis.crypto.subtle.encrypt(
            { name: 'AES-GCM', iv: nonce, additionalData: packNames([name]) }, this.key, await compress(block));
        const all = new Uint8Array(NONCE + sealed.byteLength);
        all.set(nonce);
        all.set(new Uint8Array(sealed), NONCE);
        return all;
    }

    /** The block, once it is known to be the one the name was made from. */
    async open(name: string, sealed: Uint8Array): Promise<Uint8Array> {
        let packed: ArrayBuffer;
        try {
            packed = await globalThis.crypto.subtle.decrypt(
                { name: 'AES-GCM', iv: sealed.slice(0, NONCE), additionalData: packNames([name]) }, this.key, sealed.slice(NONCE));
        } catch {
            throw new SealedError('The seal on part of a copy is broken');
        }
        const block = await decompress(new Uint8Array(packed), BLOCK_BYTES);
        if (await this.name(block) !== name) throw new SealedError('Part of a copy is not what its name says');
        return block;
    }
}
