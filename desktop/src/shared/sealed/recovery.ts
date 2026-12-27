/**
 * Recovery codes: kept away from the devices, any one of them opens the records
 * when every device is lost. Each works once.
 *
 * The clinic's list of devices holds, for each code, one that no machine
 * carries. Its private keys, and a join code, are sealed under its code and
 * kept by the service, which cannot open them. Being on the list, it is handed
 * every new clinic key like any device, so the code on paper stays good.
 *
 *     code: 128 random bits and a 12-bit check, as XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX
 *     kept: nonce (12) | AES-256-GCM
 */
import { concatBytes, fromBase64Url, SealedError, sha256, toBase64Url } from './bytes';
import { ID_PATTERN } from './envelope';

/** Crockford's letters: no I, L, O or U to mistake for another. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const SECRET = 16;
const NONCE = 12;
const LENGTH = 28;
const FORMAT = 'NalamDesk recovery 1';
/** Where the service keeps a clinic's sealed recovery: 128 bits, as base64url. */
export const LOCATOR_PATTERN = /^[A-Za-z0-9_-]{22}$/;

/** The recovery's id on the clinic's list starts with this. */
export const RECOVERY_DEVICE_PREFIX = 'recovery-';
export const isRecoveryDevice = (id: string) => id.startsWith(RECOVERY_DEVICE_PREFIX);
/** How many codes a clinic is given at a time. */
export const RECOVERY_CODES = 5;

export interface Recovery {
    /** A join code, as any device is given. */
    ticket: string;
    /** The id the recovery device has on the clinic's list. */
    device: string;
    /** Its Ed25519 and X25519 private keys, PKCS#8. */
    signingKey: Uint8Array;
    boxKey: Uint8Array;
}

const notACode = () => new Error('That is not a recovery code. Check it against the one you wrote down.');

/** The check catches a mistyped code before anything is asked of the service. */
const checkBits = async (secret: Uint8Array) => {
    const digest = await sha256(secret);
    return (digest[0] << 4) | (digest[1] >> 4);
};

/** Takes bits in at one width and hands them out at another, first ones first. */
function regroup(values: ArrayLike<number>, from: number, to: number): number[] {
    const groups: number[] = [];
    let held = 0;
    let bits = 0;
    for (let i = 0; i < values.length; i++) {
        held = (held << from) | values[i];
        for (bits += from; bits >= to; bits -= to) groups.push((held >> (bits - to)) & ((1 << to) - 1));
        held &= (1 << bits) - 1;
    }
    return groups;
}

export async function formatRecoveryCode(secret: Uint8Array): Promise<string> {
    // 128 bits of secret and 12 of check make 28 letters exactly.
    const check = await checkBits(secret);
    const groups = regroup([...regroup(secret, 8, 4), check >> 8, (check >> 4) & 15, check & 15], 4, 5);
    return groups.map((digit) => ALPHABET[digit]).join('').match(/.{4}/g)!.join('-');
}

export const newRecoveryCode = () => formatRecoveryCode(globalThis.crypto.getRandomValues(new Uint8Array(SECRET)));

/** The secret in a typed code. Spaces, dashes and small letters are fine. */
export async function readRecoveryCode(code: string): Promise<Uint8Array> {
    const text = code.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
    const digits = Array.from(text, (letter) => ALPHABET.indexOf(letter));
    if (digits.length !== LENGTH || digits.includes(-1)) throw notACode();
    // The 140 bits are the 16 bytes, then the check.
    const nibbles = regroup(digits, 5, 4);
    const secret = Uint8Array.from({ length: SECRET }, (_, i) => (nibbles[2 * i] << 4) | nibbles[2 * i + 1]);
    const check = (nibbles[32] << 8) | (nibbles[33] << 4) | nibbles[34];
    if (check !== await checkBits(secret)) throw notACode();
    return secret;
}

async function derive(code: string, use: 'locate' | 'seal') {
    const { subtle } = globalThis.crypto;
    const material = await subtle.importKey('raw', await readRecoveryCode(code), 'HKDF', false, ['deriveBits']);
    const info = new TextEncoder().encode(`${FORMAT}\n${use}`);
    return new Uint8Array(await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info }, material, 256));
}

const cipher = async (code: string) =>
    globalThis.crypto.subtle.importKey('raw', await derive(code, 'seal'), 'AES-GCM', false, ['encrypt', 'decrypt']);

const additionalData = new TextEncoder().encode(FORMAT);

/** The name the service files the sealed recovery under. It tells nothing about the code. */
export const recoveryLocator = async (code: string) => toBase64Url((await derive(code, 'locate')).subarray(0, 16));

export async function sealRecovery(code: string, recovery: Recovery): Promise<Uint8Array> {
    const json = JSON.stringify({ ...recovery, signingKey: toBase64Url(recovery.signingKey), boxKey: toBase64Url(recovery.boxKey) });
    const nonce = globalThis.crypto.getRandomValues(new Uint8Array(NONCE));
    const sealed = await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData },
        await cipher(code), new TextEncoder().encode(json));
    return concatBytes([nonce, new Uint8Array(sealed)]);
}

export async function openRecovery(code: string, sealed: Uint8Array): Promise<Recovery> {
    const key = await cipher(code);
    try {
        const plain = await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv: sealed.subarray(0, NONCE), additionalData },
            key, sealed.subarray(NONCE));
        const { ticket, device, signingKey, boxKey } = JSON.parse(new TextDecoder().decode(plain));
        if (typeof ticket !== 'string' || typeof device !== 'string' || !ID_PATTERN.test(device)) throw new Error('incomplete');
        return { ticket, device, signingKey: fromBase64Url(signingKey), boxKey: fromBase64Url(boxKey) };
    } catch {
        throw new SealedError('What the service holds for this code cannot be opened');
    }
}
