/**
 * `node:crypto` for the worker: what the records, ABDM and cloud code takes
 * from it, and nothing else. That code is shared with the server and the
 * desktop and works without waiting, which the browser's own cryptography
 * cannot do, so this is audited JavaScript (noble) behind Node's names.
 */
import { gcm } from '@noble/ciphers/aes.js';
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { md5 } from '@noble/hashes/legacy.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { Buffer } from './buffer';

type Bytes = Uint8Array;
type Curve = 'ed25519' | 'x25519';
type Encoding = 'hex' | 'base64' | 'base64url';

const HASHES = { sha256, md5 };
const CURVES = { ed25519, x25519 };
const bytesOf = (data: string | Bytes): Bytes => (typeof data === 'string' ? Buffer.from(data, 'utf8') : data);
const hashNamed = (algorithm: string) => {
    const hash = HASHES[algorithm as keyof typeof HASHES];
    if (!hash) throw new Error(`Hash ${algorithm} is not available in the browser`);
    return hash;
};

/** Node's shape for a hash or a keyed one: any number of updates, then one digest. */
function digester(state: { update(data: Bytes): unknown; digest(): Bytes }) {
    const self = {
        update(data: string | Bytes, _encoding?: string) {
            state.update(bytesOf(data));
            return self;
        },
        digest(encoding?: Encoding): any {
            const out = Buffer.from(state.digest());
            return encoding ? out.toString(encoding as any) : out;
        }
    };
    return self;
}
export const createHash = (algorithm: string) => digester(hashNamed(algorithm).create());
export const createHmac = (algorithm: string, key: string | Bytes) => digester(hmac.create(hashNamed(algorithm), bytesOf(key)));

export const hkdfSync = (algorithm: string, secret: Bytes, salt: Bytes, info: Bytes, length: number): ArrayBuffer =>
    new Uint8Array(hkdf(hashNamed(algorithm), secret, salt, info, length)).buffer;

export const randomBytes = (size: number) => Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(size)));
export const randomUUID = () => globalThis.crypto.randomUUID();
/** From `min` up to but not including `max`, every number as likely as another. */
export function randomInt(min: number, max: number): number {
    const range = max - min;
    if (!Number.isSafeInteger(range) || range <= 0 || range > 2 ** 32) throw new Error('That range is not available');
    const fair = 2 ** 32 - (2 ** 32 % range);
    for (;;) {
        const [drawn] = globalThis.crypto.getRandomValues(new Uint32Array(1));
        if (drawn < fair) return min + (drawn % range);
    }
}
export function timingSafeEqual(a: Bytes, b: Bytes): boolean {
    if (a.length !== b.length) throw new RangeError('Input buffers must have the same byte length');
    let differs = 0;
    for (let i = 0; i < a.length; i++) differs |= a[i] ^ b[i];
    return differs === 0;
}

// ---- Keys: Ed25519 and X25519, raw or in the wrappers Node writes ----

const PREFIX: Record<Curve, { spki: Bytes; pkcs8: Bytes }> = {
    ed25519: { spki: Buffer.from('302a300506032b6570032100', 'hex'), pkcs8: Buffer.from('302e020100300506032b657004220420', 'hex') },
    x25519: { spki: Buffer.from('302a300506032b656e032100', 'hex'), pkcs8: Buffer.from('302e020100300506032b656e04220420', 'hex') }
};

export class KeyObject {
    constructor(readonly type: 'public' | 'private', readonly asymmetricKeyType: Curve, readonly raw: Bytes) { }

    export({ type, format }: { type: 'spki' | 'pkcs8'; format: 'der' | 'pem' }): any {
        if (type !== (this.type === 'public' ? 'spki' : 'pkcs8')) throw new Error(`A ${this.type} key has no ${type} form`);
        const der = Buffer.concat([PREFIX[this.asymmetricKeyType][type], this.raw]);
        if (format === 'der') return der;
        const label = this.type === 'public' ? 'PUBLIC' : 'PRIVATE';
        return `-----BEGIN ${label} KEY-----\n${der.toString('base64')}\n-----END ${label} KEY-----\n`;
    }
}

type KeyInput = string | KeyObject | { key: string | Bytes; format?: string; type?: string };

function read(type: 'public' | 'private', input: Exclude<KeyInput, KeyObject>): KeyObject {
    const key = typeof input === 'string' ? input : input.key;
    const der = typeof key === 'string' ? Buffer.from(key.replace(/-----[^-]+-----|\s/g, ''), 'base64') : Buffer.from(key);
    for (const curve of ['ed25519', 'x25519'] as const) {
        const prefix = PREFIX[curve][type === 'public' ? 'spki' : 'pkcs8'];
        if (der.length === prefix.length + 32 && Buffer.compare(der.subarray(0, prefix.length), prefix) === 0) {
            return new KeyObject(type, curve, Uint8Array.from(der.subarray(prefix.length)));
        }
    }
    throw new Error(`Not a ${type} key that can be read here`);
}
export const createPrivateKey = (input: Exclude<KeyInput, KeyObject>) => read('private', input);
export function createPublicKey(input: KeyInput): KeyObject {
    if (!(input instanceof KeyObject)) return read('public', input);
    return input.type === 'public' ? input
        : new KeyObject('public', input.asymmetricKeyType, CURVES[input.asymmetricKeyType].getPublicKey(input.raw));
}
export function generateKeyPairSync(type: string) {
    if (type !== 'ed25519' && type !== 'x25519') throw new Error(`Keys of type ${type} are not available in the browser`);
    const privateKey = new KeyObject('private', type, CURVES[type].utils.randomSecretKey());
    return { privateKey, publicKey: createPublicKey(privateKey) };
}

function expect(key: KeyObject, type: KeyObject['type'], curve: Curve) {
    if (key?.type !== type || key.asymmetricKeyType !== curve) throw new Error(`That needs a ${type} ${curve} key`);
    return key.raw;
}
export const sign = (_algorithm: null, data: Bytes, key: KeyObject) => Buffer.from(ed25519.sign(data, expect(key, 'private', 'ed25519')));
/** Refuses a peer key that would make the secret all zeros, as Node does. */
export const diffieHellman = ({ privateKey, publicKey }: { privateKey: KeyObject; publicKey: KeyObject }) =>
    Buffer.from(x25519.getSharedSecret(expect(privateKey, 'private', 'x25519'), expect(publicKey, 'public', 'x25519')));

// ---- AES-256-GCM. Nothing is given out before the tag has been checked. ----

const TAG = 16;
function gcmOnly(algorithm: string, key: Bytes) {
    if (algorithm !== 'aes-256-gcm' || key.length !== 32) throw new Error(`Cipher ${algorithm} is not available in the browser`);
}
export function createCipheriv(algorithm: string, key: Bytes, iv: Bytes) {
    gcmOnly(algorithm, key);
    const parts: Bytes[] = [];
    let aad: Bytes | undefined;
    let tag: Bytes | null = null;
    return {
        setAAD(data: Bytes) { aad = data; },
        update(data: string | Bytes, _encoding?: string) {
            parts.push(bytesOf(data));
            return Buffer.alloc(0);
        },
        final() {
            const sealed = gcm(key, iv, aad).encrypt(Buffer.concat(parts));
            tag = sealed.subarray(-TAG);
            return Buffer.from(sealed.subarray(0, -TAG));
        },
        getAuthTag() {
            if (!tag) throw new Error('The cipher is not finished');
            return Buffer.from(tag);
        }
    };
}
export function createDecipheriv(algorithm: string, key: Bytes, iv: Bytes) {
    gcmOnly(algorithm, key);
    const parts: Bytes[] = [];
    let aad: Bytes | undefined;
    let tag: Bytes | null = null;
    return {
        setAAD(data: Bytes) { aad = data; },
        setAuthTag(value: Bytes) {
            if (value.length !== TAG) throw new Error('Invalid authentication tag length');
            tag = value;
        },
        update(data: Bytes) {
            parts.push(data);
            return Buffer.alloc(0);
        },
        final() {
            if (!tag) throw new Error('The tag is missing');
            return Buffer.from(gcm(key, iv, aad).decrypt(Buffer.concat([...parts, tag])));
        }
    };
}

export const constants = { RSA_PKCS1_OAEP_PADDING: 4 };
/** Only WebCrypto has RSA here, and it cannot answer at once: see `encryptForAbdm`. */
export function publicEncrypt(): never {
    throw new Error('RSA is not available at once in the browser');
}
