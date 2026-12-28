/**
 * Handing a new clinic key to the devices that stay, after one is removed. Each
 * gets its own copy, sealed to its X25519 public key, so that the removed
 * device, which still holds the old clinic key, cannot open any of them.
 *
 *     sender's one-off public key (32) | nonce (12) | AES-256-GCM
 */
import { concatBytes, SealedError, sha256Hex } from './bytes';

export const CLINIC_KEY_BYTES = 32;
const PUBLIC = 32;
const NONCE = 12;

/** A device's two public keys, as the clinic's list holds them: signing, then receiving. */
export const DEVICE_KEY_BYTES = 64;
export const signingKeyOf = (device: Uint8Array) => device.subarray(0, 32);
export const receivingKeyOf = (device: Uint8Array) => device.subarray(32, DEVICE_KEY_BYTES);

/** What the wrapped key is for, so that it cannot be passed off as anything else. */
export interface Purpose {
    clinic: string;
    /** Which of the clinic's keys this is: 0 for the first, one more per removal. */
    epoch: number;
}

async function sealingKey(secret: ArrayBuffer, sender: Uint8Array, receiver: Uint8Array, { clinic, epoch }: Purpose) {
    const { subtle } = globalThis.crypto;
    const material = await subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
    const info = new TextEncoder().encode(`NalamDesk clinic key\n${clinic}\n${epoch}`);
    return subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: concatBytes([sender, receiver]), info },
        material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

/**
 * Shows that `device` holds a clinic key, to those who hold it too. It goes in
 * the records, which are sealed under that key.
 */
export const keyHeld = (key: Uint8Array, device: string, { clinic, epoch }: Purpose): Promise<string> =>
    sha256Hex(concatBytes([new TextEncoder().encode(`NalamDesk key held\n${clinic}\n${epoch}\n${device}\n`), key]));

/** A key for files kept beside the records, one for each use, so that none opens anything else. */
export async function fileKey(key: Uint8Array, use: string, { clinic, epoch }: Purpose): Promise<CryptoKey> {
    const { subtle } = globalThis.crypto;
    const material = await subtle.importKey('raw', key, 'HKDF', false, ['deriveKey']);
    const info = new TextEncoder().encode(`NalamDesk files\n${use}\n${clinic}\n${epoch}`);
    return subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info },
        material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

/** A key that names files by their contents. Without it, a name says nothing of them. */
export async function namingKey(key: Uint8Array, use: string, { clinic, epoch }: Purpose): Promise<CryptoKey> {
    const { subtle } = globalThis.crypto;
    const material = await subtle.importKey('raw', key, 'HKDF', false, ['deriveKey']);
    const info = new TextEncoder().encode(`NalamDesk file names\n${use}\n${clinic}\n${epoch}`);
    return subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info },
        material, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign']);
}

const publicKey = (raw: Uint8Array) => globalThis.crypto.subtle.importKey('raw', raw, 'X25519', false, []);

const ATTEMPTS = 20;

/**
 * A key pair used once: its public half, and the secret it shares with
 * `receiver`. WebKit's Linux build cuts a leading zero byte off a curve key and
 * then refuses it (WebKit PR 76336), so such a pair is made again.
 */
export async function oneOffAgreement(receiver: Uint8Array): Promise<{ oneOff: Uint8Array; secret: ArrayBuffer }> {
    const { subtle } = globalThis.crypto;
    const theirs = await publicKey(receiver);
    for (let attempt = 1; ; attempt++) {
        try {
            const once = await subtle.generateKey('X25519', false, ['deriveBits']) as CryptoKeyPair;
            const oneOff = new Uint8Array(await subtle.exportKey('raw', once.publicKey));
            const secret = await subtle.deriveBits({ name: 'X25519', public: theirs }, once.privateKey, 256);
            if (oneOff[0] !== 0) return { oneOff, secret };
        } catch (error: any) {
            if (error?.name !== 'OperationError' || attempt === ATTEMPTS) throw error;
        }
        if (attempt === ATTEMPTS) throw new Error('This browser cannot make usable keys');
    }
}

export async function wrapKey(clinicKey: Uint8Array, device: Uint8Array, purpose: Purpose): Promise<Uint8Array> {
    const { subtle } = globalThis.crypto;
    const receiver = receivingKeyOf(device);
    const { oneOff: sender, secret } = await oneOffAgreement(receiver);
    const nonce = globalThis.crypto.getRandomValues(new Uint8Array(NONCE));
    const sealed = await subtle.encrypt({ name: 'AES-GCM', iv: nonce },
        await sealingKey(secret, sender, receiver, purpose), clinicKey);
    return concatBytes([sender, nonce, new Uint8Array(sealed)]);
}

/** Opens what `wrapKey` made for this device. */
export async function unwrapKey(wrapped: Uint8Array, privateKey: CryptoKey, device: Uint8Array, purpose: Purpose): Promise<Uint8Array> {
    const { subtle } = globalThis.crypto;
    try {
        const sender = wrapped.subarray(0, PUBLIC);
        const secret = await subtle.deriveBits({ name: 'X25519', public: await publicKey(sender) }, privateKey, 256);
        const key = await subtle.decrypt({ name: 'AES-GCM', iv: wrapped.subarray(PUBLIC, PUBLIC + NONCE) },
            await sealingKey(secret, sender, receivingKeyOf(device), purpose), wrapped.subarray(PUBLIC + NONCE));
        if (key.byteLength !== CLINIC_KEY_BYTES) throw new Error('not a key');
        return new Uint8Array(key);
    } catch {
        throw new SealedError('The new organisation key cannot be opened on this device');
    }
}
