/** A device's own keys. The private ones stay on it. */
import { concatBytes } from '../../shared/sealed/bytes';

/** Where the 32-byte private key starts in an Ed25519 or X25519 PKCS#8. */
const PRIVATE_AT = 16;
const ATTEMPTS = 20;

async function generate(extractable: boolean) {
    const { subtle } = globalThis.crypto;
    const signing = await subtle.generateKey('Ed25519', extractable, ['sign', 'verify']) as CryptoKeyPair;
    const box = await subtle.generateKey('X25519', extractable, ['deriveBits']) as CryptoKeyPair;
    const raw = [
        new Uint8Array(await subtle.exportKey('raw', signing.publicKey)),
        new Uint8Array(await subtle.exportKey('raw', box.publicKey))
    ];
    const firstBytes = raw.map((key) => key[0]);
    if (extractable) {
        for (const key of [signing.privateKey, box.privateKey]) {
            firstBytes.push(new Uint8Array(await subtle.exportKey('pkcs8', key))[PRIVATE_AT]);
        }
    }
    return {
        startsWithZero: firstBytes.includes(0),
        keys: {
            /** What the clinic's list of devices holds. */
            publicKeys: concatBytes(raw),
            signingKey: signing.privateKey,
            boxKey: box.privateKey
        }
    };
}

/**
 * `extractable` lets the private keys be written out, as the recovery's must be.
 *
 * WebKit's Linux build cuts a leading zero byte off a curve key and then
 * refuses it (WebKit PR 76336), so keys that start with one are made again.
 */
export async function newDeviceKeys(extractable = false) {
    for (let attempt = 1; ; attempt++) {
        try {
            const made = await generate(extractable);
            if (!made.startsWithZero) return made.keys;
        } catch (error: any) {
            // The same fault can fail the making of a key.
            if (error?.name !== 'OperationError' || attempt === ATTEMPTS) throw error;
        }
        if (attempt === ATTEMPTS) throw new Error('This browser cannot make usable keys');
    }
}

export const importSigningKey = (pkcs8: Uint8Array) => globalThis.crypto.subtle.importKey('pkcs8', pkcs8, 'Ed25519', false, ['sign']);
export const importBoxKey = (pkcs8: Uint8Array) => globalThis.crypto.subtle.importKey('pkcs8', pkcs8, 'X25519', false, ['deriveBits']);
