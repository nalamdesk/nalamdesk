/**
 * A clinic's whole records as one file it keeps itself, sealed under a password
 * chosen when the file is made. The service never sees the file or the password.
 *
 *     "NDX1" | salt 16 | nonce 12 | AES-256-GCM(deflate(database))
 */
import { argon2id } from 'hash-wasm';
import { compress, concatBytes, decompress, SealedError } from '../../shared/sealed/bytes';
import { MAX_DATABASE } from '../../shared/sealed/envelope';

export const EXPORT_PASSWORD_MIN = 12;

const MAGIC = new TextEncoder().encode('NDX1');
const SALT = 16;
const NONCE = 12;
const START = MAGIC.length + SALT + NONCE;

/** Slow on purpose: the file can be copied and guessed at for as long as anyone likes. */
async function fileKey(password: string, salt: Uint8Array): Promise<CryptoKey> {
    const raw = await argon2id({ password, salt, iterations: 3, parallelism: 1, memorySize: 65536, hashLength: 32, outputType: 'binary' });
    return globalThis.crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function sealExport(password: string, database: Uint8Array): Promise<Uint8Array> {
    if (password.length < EXPORT_PASSWORD_MIN) throw new Error(`Use a password of at least ${EXPORT_PASSWORD_MIN} characters`);
    const salt = globalThis.crypto.getRandomValues(new Uint8Array(SALT));
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(NONCE));
    const sealed = await globalThis.crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: concatBytes([MAGIC, salt]) },
        await fileKey(password, salt), await compress(database));
    return concatBytes([MAGIC, salt, iv, new Uint8Array(sealed)]);
}

export async function openExport(password: string, file: Uint8Array): Promise<Uint8Array> {
    if (file.length <= START || MAGIC.some((byte, i) => file[i] !== byte)) throw new SealedError('That is not a NalamDesk export file');
    const salt = file.slice(MAGIC.length, MAGIC.length + SALT);
    let packed: ArrayBuffer;
    try {
        packed = await globalThis.crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: file.slice(MAGIC.length + SALT, START), additionalData: concatBytes([MAGIC, salt]) },
            await fileKey(password, salt), file.slice(START));
    } catch {
        throw new SealedError('Wrong password, or the file is damaged');
    }
    return decompress(new Uint8Array(packed), MAX_DATABASE);
}
