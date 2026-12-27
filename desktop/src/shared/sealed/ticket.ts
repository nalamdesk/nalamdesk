/**
 * What a new device must be given to open a clinic, shown as a QR code by a
 * device that already can. It never passes through our side. It carries how far
 * the clinic's history has got, without which a new device could be handed an
 * old copy of the records and not know.
 */
import { fromBase64Url, SealedError, toBase64Url } from './bytes';
import { ID_PATTERN } from './envelope';
import { CLINIC_KEY_BYTES, DEVICE_KEY_BYTES, signingKeyOf } from './keys';
import type { Position } from './history';

export interface ClinicTicket {
    clinic: string;
    /** The clinic's AES-256 keys, oldest first: the last seals new saves. */
    keys: Uint8Array[];
    /** Approved devices: id to its two public keys. */
    devices: Record<string, Uint8Array>;
    /** Removed devices, whose earlier saves are still in the history. */
    former?: Record<string, Uint8Array>;
    seen: Position;
}

const PREFIX = 'NDJ1.';

const toText = (devices: Record<string, Uint8Array>) =>
    Object.fromEntries(Object.entries(devices).map(([id, key]) => [id, toBase64Url(key)]));

export function encodeTicket(ticket: ClinicTicket): string {
    const json = JSON.stringify({
        clinic: ticket.clinic,
        keys: ticket.keys.map(toBase64Url),
        devices: toText(ticket.devices),
        former: ticket.former && toText(ticket.former),
        seen: ticket.seen
    });
    const text = PREFIX + toBase64Url(new TextEncoder().encode(json));
    decodeTicket(text); // never hand out a ticket a device would refuse
    return text;
}

export function decodeTicket(text: string): ClinicTicket {
    const fail = () => new SealedError('This is not a join code for an organisation');
    if (!text.startsWith(PREFIX)) throw fail();
    let data: any;
    try {
        data = JSON.parse(new TextDecoder().decode(fromBase64Url(text.slice(PREFIX.length))));
    } catch {
        throw fail();
    }
    const { clinic, keys, devices, former = {}, seen } = data ?? {};
    if (typeof clinic !== 'string' || !ID_PATTERN.test(clinic) || !Array.isArray(keys)) throw fail();
    if (!devices || typeof devices !== 'object' || !former || typeof former !== 'object') throw fail();
    if (!Number.isSafeInteger(seen?.n) || seen.n < 0 || typeof seen.head !== 'string' || !/^[0-9a-f]{64}$/.test(seen.head)) throw fail();
    const bytes = (value: unknown, length: number) => {
        const decoded = typeof value === 'string' ? fromBase64Url(value) : new Uint8Array(0);
        if (decoded.length !== length) throw fail();
        return decoded;
    };
    const deviceKeys = (map: object) => Object.fromEntries(Object.entries(map).map(([id, publicKey]) => {
        if (!ID_PATTERN.test(id)) throw fail();
        return [id, bytes(publicKey, DEVICE_KEY_BYTES)];
    }));
    const approved = deviceKeys(devices);
    const removed = deviceKeys(former);
    // One key to start with, and one more for every device removed since.
    if (!Object.keys(approved).length || keys.length !== Object.keys(removed).length + 1) throw fail();
    return {
        clinic, keys: keys.map((key: unknown) => bytes(key, CLINIC_KEY_BYTES)), devices: approved, former: removed,
        seen: { n: seen.n, head: seen.head }
    };
}

export function importClinicKey(key: Uint8Array): Promise<CryptoKey> {
    return globalThis.crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function importRoster(devices: Record<string, Uint8Array>): Promise<Record<string, CryptoKey>> {
    const roster: Record<string, CryptoKey> = {};
    for (const [id, key] of Object.entries(devices)) {
        roster[id] = await globalThis.crypto.subtle.importKey('raw', signingKeyOf(key), 'Ed25519', true, ['verify']);
    }
    return roster;
}

/** The names devices give themselves. Nothing else may be approved: a `recovery-` one would be hidden from the list. */
export const STAFF_DEVICE_NAME = /^(phone|tablet|computer)-[0-9a-f]{6}$/;
const DEVICE_NAME = /^(phone|tablet|computer|connector)-[0-9a-f]{6}$/;

/** What a new device shows a device already approved: its name and public keys. */
export interface JoinRequest {
    device: string;
    publicKeys: Uint8Array;
}

const REQUEST_PREFIX = 'NDQ1.';

export function encodeJoinRequest({ device, publicKeys }: JoinRequest): string {
    const json = JSON.stringify({ device, keys: toBase64Url(publicKeys) });
    return REQUEST_PREFIX + toBase64Url(new TextEncoder().encode(json));
}

export function decodeJoinRequest(text: string): JoinRequest {
    const fail = () => new SealedError('This is not a request to join');
    if (!text.startsWith(REQUEST_PREFIX)) throw fail();
    try {
        const { device, keys } = JSON.parse(new TextDecoder().decode(fromBase64Url(text.slice(REQUEST_PREFIX.length))));
        const publicKeys = fromBase64Url(keys);
        if (typeof device !== 'string' || !DEVICE_NAME.test(device) || publicKeys.length !== DEVICE_KEY_BYTES) throw fail();
        return { device, publicKeys };
    } catch {
        throw fail();
    }
}
