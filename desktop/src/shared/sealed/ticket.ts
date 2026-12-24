/**
 * What a new device must be given to open a clinic, shown as a QR code by a
 * device that already can. It never passes through our side. It carries how far
 * the clinic's history has got, without which a new device could be handed an
 * old copy of the records and not know.
 */
import { fromBase64Url, SealedError, toBase64Url } from './bytes';
import { ID_PATTERN } from './envelope';
import type { Position } from './history';

export interface ClinicTicket {
    clinic: string;
    /** The clinic's AES-256 key. */
    key: Uint8Array;
    /** Approved devices: id to raw Ed25519 public key. */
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
        key: toBase64Url(ticket.key),
        devices: toText(ticket.devices),
        former: ticket.former && toText(ticket.former),
        seen: ticket.seen
    });
    const text = PREFIX + toBase64Url(new TextEncoder().encode(json));
    decodeTicket(text); // never hand out a ticket a device would refuse
    return text;
}

export function decodeTicket(text: string): ClinicTicket {
    const fail = () => new SealedError('This is not a clinic join code');
    if (!text.startsWith(PREFIX)) throw fail();
    let data: any;
    try {
        data = JSON.parse(new TextDecoder().decode(fromBase64Url(text.slice(PREFIX.length))));
    } catch {
        throw fail();
    }
    const { clinic, key, devices, former = {}, seen } = data ?? {};
    if (typeof clinic !== 'string' || !ID_PATTERN.test(clinic) || typeof key !== 'string') throw fail();
    if (!devices || typeof devices !== 'object' || !former || typeof former !== 'object') throw fail();
    if (!Number.isSafeInteger(seen?.n) || seen.n < 0 || typeof seen.head !== 'string' || !/^[0-9a-f]{64}$/.test(seen.head)) throw fail();
    const bytes = (value: unknown) => {
        const decoded = typeof value === 'string' ? fromBase64Url(value) : new Uint8Array(0);
        if (decoded.length !== 32) throw fail();
        return decoded;
    };
    const keys = (map: object) => Object.fromEntries(Object.entries(map).map(([id, publicKey]) => {
        if (!ID_PATTERN.test(id)) throw fail();
        return [id, bytes(publicKey)];
    }));
    const approved = keys(devices);
    if (!Object.keys(approved).length) throw fail();
    return { clinic, key: bytes(key), devices: approved, former: keys(former), seen: { n: seen.n, head: seen.head } };
}

export function importClinicKey(key: Uint8Array): Promise<CryptoKey> {
    return globalThis.crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function importRoster(devices: Record<string, Uint8Array>): Promise<Record<string, CryptoKey>> {
    const roster: Record<string, CryptoKey> = {};
    for (const [id, key] of Object.entries(devices)) {
        roster[id] = await globalThis.crypto.subtle.importKey('raw', key, 'Ed25519', true, ['verify']);
    }
    return roster;
}
