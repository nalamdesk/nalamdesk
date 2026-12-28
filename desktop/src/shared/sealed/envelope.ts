/**
 * What leaves a device: one sealed save (`entry`) or one sealed copy of the
 * whole database (`snapshot`).
 *
 *     "NDS1" | header length | header (JSON) | nonce | AES-256-GCM | Ed25519
 *
 * The header is all our side can read. It is authenticated by the seal and,
 * with everything else, signed by the device that wrote it.
 */
import { concatBytes, SealedError } from './bytes';

export type EnvelopeKind = 'entry' | 'snapshot';

export interface EnvelopeHeader {
    v: 1;
    /** Clinic. */
    c: string;
    k: EnvelopeKind;
    /** Entry: its own number. Snapshot: the number of the last entry inside. */
    n: number;
    /** Entry: hash of the entry before. Snapshot: hash of the last entry inside. */
    p: string;
    /** Device that wrote and signed it. */
    d: string;
    /** Which of the clinic's keys sealed it: 0 for the first, one more per removal. */
    e: number;
    /** Snapshot only: size of the database in bytes. */
    size?: number;
    /** Snapshot only: sent in parts, and the hash of the list of them (`parts.ts`). */
    parts?: string;
    /** Entry only: this save also changes which devices may save. */
    r?: DeviceChange;
}

/** A device's id and two public keys (base64url) to add, or an id to remove. */
export type DeviceChange = { add: [string, string] } | { remove: string };

/** The hash before the first entry. */
export const NO_ENTRY = '0'.repeat(64);

export const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

const MAGIC = new TextEncoder().encode('NDS1');
const MAX_HEADER = 512;
const NONCE = 12;
const TAG = 16;
const SIGNATURE = 64;
/** More than a million visits. SQLite and the browsers' own files go further; no device has been tried with more. */
export const MAX_DATABASE = 2 * 1024 * 1024 * 1024;
/** In one piece, it is held in memory whole. */
export const MAX_WHOLE_DATABASE = 512 * 1024 * 1024;

const isId = (value: unknown) => typeof value === 'string' && ID_PATTERN.test(value);

function isDeviceChange(change: any): boolean {
    if (!change || typeof change !== 'object' || Object.keys(change).length !== 1) return false;
    if ('remove' in change) return isId(change.remove);
    // 86 base64url characters are the 64 bytes of a device's two keys.
    return Array.isArray(change.add) && change.add.length === 2 && isId(change.add[0]) &&
        typeof change.add[1] === 'string' && /^[A-Za-z0-9_-]{86}$/.test(change.add[1]);
}

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

export function checkHeader(header: any): EnvelopeHeader {
    const fail = () => { throw new SealedError('The header is not one of ours'); };
    if (!header || typeof header !== 'object' || header.v !== 1) fail();
    if (typeof header.c !== 'string' || !ID_PATTERN.test(header.c)) fail();
    if (typeof header.d !== 'string' || !ID_PATTERN.test(header.d)) fail();
    if (header.k !== 'entry' && header.k !== 'snapshot') fail();
    if (!isCount(header.n) || (header.k === 'entry' && header.n < 1) || !isCount(header.e)) fail();
    if (typeof header.p !== 'string' || !/^[0-9a-f]{64}$/.test(header.p)) fail();
    if (header.parts !== undefined && !(header.k === 'snapshot' && typeof header.parts === 'string' && /^[0-9a-f]{64}$/.test(header.parts))) fail();
    const most = header.parts === undefined ? MAX_WHOLE_DATABASE : MAX_DATABASE;
    if (header.k === 'snapshot' ? !(isCount(header.size) && header.size <= most) : header.size !== undefined) fail();
    if (header.r !== undefined && !(header.k === 'entry' && isDeviceChange(header.r))) fail();
    return header as EnvelopeHeader;
}

interface Parts {
    header: EnvelopeHeader;
    headerBytes: Uint8Array;
    nonce: Uint8Array;
    sealed: Uint8Array;
    signed: Uint8Array;
    signature: Uint8Array;
}

function split(envelope: Uint8Array): Parts {
    const fail = () => new SealedError('Not a sealed envelope');
    if (envelope.length < 8 || MAGIC.some((byte, i) => envelope[i] !== byte)) throw fail();
    const length = new DataView(envelope.buffer, envelope.byteOffset).getUint32(4);
    const body = 8 + length;
    if (length > MAX_HEADER || envelope.length < body + NONCE + TAG + SIGNATURE) throw fail();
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
        nonce: envelope.subarray(body, body + NONCE),
        sealed: envelope.subarray(body + NONCE, end),
        signed: envelope.subarray(0, end),
        signature: envelope.subarray(end)
    };
}

/** The readable part. Says nothing about whether the rest is genuine. */
export function readHeader(envelope: Uint8Array): EnvelopeHeader {
    return split(envelope).header;
}

export async function seal(key: CryptoKey, signingKey: CryptoKey, header: EnvelopeHeader, plain: Uint8Array): Promise<Uint8Array> {
    const { subtle } = globalThis.crypto;
    const headerBytes = new TextEncoder().encode(JSON.stringify(checkHeader(header)));
    if (headerBytes.length > MAX_HEADER) throw new SealedError('The header is too long');
    const length = new Uint8Array(4);
    new DataView(length.buffer).setUint32(0, headerBytes.length);
    const nonce = globalThis.crypto.getRandomValues(new Uint8Array(NONCE));
    const sealed = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: headerBytes }, key, plain));
    const signed = concatBytes([MAGIC, length, headerBytes, nonce, sealed]);
    const signature = new Uint8Array(await subtle.sign('Ed25519', signingKey, signed));
    return concatBytes([signed, signature]);
}

/** Whether the device named in the header signed it. Needs no clinic key. */
export async function verifySignature(envelope: Uint8Array, publicKey: CryptoKey): Promise<boolean> {
    const { signed, signature } = split(envelope);
    return globalThis.crypto.subtle.verify('Ed25519', publicKey, signature, signed);
}

/** The public signing keys of the devices a clinic has approved, by device id. */
export type Roster = Record<string, CryptoKey>;

export async function unseal(
    key: CryptoKey, roster: Roster, envelope: Uint8Array, expected: { c: string; k: EnvelopeKind }
): Promise<{ header: EnvelopeHeader; plain: Uint8Array }> {
    const parts = split(envelope);
    const { header } = parts;
    if (header.c !== expected.c) throw new SealedError('This belongs to another organisation');
    if (header.k !== expected.k) throw new SealedError(`Expected ${expected.k}, got ${header.k}`);
    if (!Object.prototype.hasOwnProperty.call(roster, header.d)) throw new SealedError(`Device ${header.d} is not approved`);
    if (!await globalThis.crypto.subtle.verify('Ed25519', roster[header.d], parts.signature, parts.signed)) {
        throw new SealedError('The signature does not match');
    }
    try {
        const plain = await globalThis.crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: parts.nonce, additionalData: parts.headerBytes }, key, parts.sealed);
        return { header, plain: new Uint8Array(plain) };
    } catch {
        throw new SealedError('The seal is broken');
    }
}
