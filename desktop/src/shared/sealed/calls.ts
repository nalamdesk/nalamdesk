/**
 * A call is one request from a clinic device to the clinic computer, and its
 * reply. The service passes both on and can read neither.
 *
 *     call:  "NDC1" | header length | header (JSON) | one-off X25519 key (32) | nonce (12) | AES-256-GCM | Ed25519
 *     reply: "NDR1" | nonce (12) | AES-256-GCM, under the key that the call carried
 *
 * The call is sealed to the receiving device's X25519 key and signed by the
 * sender. Its header is all the service can read, and is authenticated.
 */
import { concatBytes, fromBase64Url, SealedError, toBase64Url } from './bytes';
import { ID_PATTERN } from './envelope';
import { receivingKeyOf } from './keys';

export const MAX_CALL_BYTES = 1024 * 1024;
export const MAX_REPLY_BYTES = 8 * 1024 * 1024;
/** How long the service holds a call for its reply. */
export const CALL_WAIT_MS = 60_000;

export interface CallHeader {
    v: 1;
    /** Clinic. */
    c: string;
    from: string;
    to: string;
    /** 16 random bytes, so that a call is taken once. */
    id: string;
    /** When it was made, in seconds since 1970. */
    t: number;
    /** The number of the last save the sender holds. */
    n: number;
}

export interface CallBody {
    actor: { userId: number; facilityId: number };
    method: string;
    args: unknown[];
}

export interface CallReply {
    /** The number of the last save the answering device holds. */
    n: number;
    ok?: unknown;
    error?: string;
}

const CALL = new TextEncoder().encode('NDC1');
const REPLY = new TextEncoder().encode('NDR1');
const MAX_HEADER = 512;
const PUBLIC = 32;
const NONCE = 12;
const TAG = 16;
const SIGNATURE = 64;
const REPLY_KEY = 32;
const CALL_ID = /^[A-Za-z0-9_-]{22}$/;

const isCount = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;
const starts = (bytes: Uint8Array, magic: Uint8Array) => magic.every((byte, i) => bytes[i] === byte);
const random = (length: number) => globalThis.crypto.getRandomValues(new Uint8Array(length));

function checkHeader(header: any): CallHeader {
    const good = header && typeof header === 'object' && header.v === 1 &&
        [header.c, header.from, header.to].every((id) => typeof id === 'string' && ID_PATTERN.test(id)) &&
        typeof header.id === 'string' && CALL_ID.test(header.id) && isCount(header.t) && isCount(header.n);
    if (!good) throw new SealedError('The header of the call is not one of ours');
    return header as CallHeader;
}

function split(envelope: Uint8Array) {
    const fail = () => new SealedError('Not a sealed call');
    if (envelope.length < 8 || !starts(envelope, CALL)) throw fail();
    const length = new DataView(envelope.buffer, envelope.byteOffset).getUint32(4);
    const body = 8 + length;
    if (length > MAX_HEADER || envelope.length < body + PUBLIC + NONCE + TAG + SIGNATURE) throw fail();
    const headerBytes = envelope.subarray(8, body);
    let header: unknown;
    try {
        header = JSON.parse(new TextDecoder().decode(headerBytes));
    } catch {
        throw fail();
    }
    const end = envelope.length - SIGNATURE;
    return {
        header: checkHeader(header),
        headerBytes,
        oneOff: envelope.subarray(body, body + PUBLIC),
        nonce: envelope.subarray(body + PUBLIC, body + PUBLIC + NONCE),
        sealed: envelope.subarray(body + PUBLIC + NONCE, end),
        signed: envelope.subarray(0, end),
        signature: envelope.subarray(end)
    };
}

/** The readable part. Says nothing about whether the rest is genuine. */
export const readCallHeader = (envelope: Uint8Array): CallHeader => split(envelope).header;

/** Whether the holder of `publicKey` signed this call. */
export function verifyCall(envelope: Uint8Array, publicKey: CryptoKey): Promise<boolean> {
    const { signed, signature } = split(envelope);
    return globalThis.crypto.subtle.verify('Ed25519', publicKey, signature, signed);
}

const named = (use: string, { c, from, to, id }: CallHeader) => new TextEncoder().encode(`NalamDesk ${use}\n${c}\n${from}\n${to}\n${id}`);

async function callKey(privateKey: CryptoKey, publicKey: Uint8Array, oneOff: Uint8Array, receiver: Uint8Array, header: CallHeader) {
    const { subtle } = globalThis.crypto;
    const theirs = await subtle.importKey('raw', publicKey, 'X25519', false, []);
    const secret = await subtle.deriveBits({ name: 'X25519', public: theirs }, privateKey, 256);
    const material = await subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
    return subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: concatBytes([oneOff, receiver]), info: named('device call', header) },
        material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

const replyCipher = (raw: Uint8Array) => globalThis.crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);

/**
 * Seals a call to `receiver`, a device's two public keys as the clinic's list
 * holds them, and keeps the only other key that opens its reply.
 */
export async function sealCall(header: CallHeader, body: CallBody, receiver: Uint8Array, signingKey: CryptoKey) {
    const { subtle } = globalThis.crypto;
    const headerBytes = new TextEncoder().encode(JSON.stringify(checkHeader(header)));
    const once = await subtle.generateKey('X25519', false, ['deriveBits']) as CryptoKeyPair;
    const oneOff = new Uint8Array(await subtle.exportKey('raw', once.publicKey));
    const to = receivingKeyOf(receiver);
    const replyKey = random(REPLY_KEY);
    const nonce = random(NONCE);
    const plain = new TextEncoder().encode(JSON.stringify({ ...body, replyKey: toBase64Url(replyKey) }));
    const sealed = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: headerBytes },
        await callKey(once.privateKey, to, oneOff, to, header), plain));
    const length = new Uint8Array(4);
    new DataView(length.buffer).setUint32(0, headerBytes.length);
    const signed = concatBytes([CALL, length, headerBytes, oneOff, nonce, sealed]);
    const signature = new Uint8Array(await subtle.sign('Ed25519', signingKey, signed));
    const cipher = await replyCipher(replyKey);

    return {
        envelope: concatBytes([signed, signature]),
        async openReply(reply: Uint8Array): Promise<CallReply> {
            try {
                if (!starts(reply, REPLY)) throw new Error('not a reply');
                const at = REPLY.length + NONCE;
                const opened = await subtle.decrypt(
                    { name: 'AES-GCM', iv: reply.subarray(REPLY.length, at), additionalData: named('device reply', header) },
                    cipher, reply.subarray(at));
                return JSON.parse(new TextDecoder().decode(opened));
            } catch {
                throw new SealedError('The reply is not the one to this call');
            }
        }
    };
}

/**
 * Opens a call sealed to this device. Check the signature with `verifyCall`
 * first: the seal alone does not say who sent it.
 */
export async function openCall(envelope: Uint8Array, boxKey: CryptoKey, me: Uint8Array) {
    const { subtle } = globalThis.crypto;
    const { header, headerBytes, oneOff, nonce, sealed } = split(envelope);
    let body: CallBody;
    let cipher: CryptoKey;
    try {
        const key = await callKey(boxKey, oneOff, oneOff, receivingKeyOf(me), header);
        const plain = await subtle.decrypt({ name: 'AES-GCM', iv: nonce, additionalData: headerBytes }, key, sealed);
        const { replyKey, actor, method, args } = JSON.parse(new TextDecoder().decode(plain));
        if (typeof method !== 'string' || !Array.isArray(args) || !actor) throw new Error('not a call');
        cipher = await replyCipher(fromBase64Url(replyKey));
        body = { actor: { userId: Number(actor.userId), facilityId: Number(actor.facilityId) }, method, args };
    } catch {
        throw new SealedError('The call cannot be opened');
    }
    return {
        header,
        body,
        async sealReply(reply: CallReply): Promise<Uint8Array> {
            const iv = random(NONCE);
            const plain = new TextEncoder().encode(JSON.stringify(reply));
            const out = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: named('device reply', header) }, cipher, plain);
            return concatBytes([REPLY, iv, new Uint8Array(out)]);
        }
    };
}
