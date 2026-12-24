/**
 * The rules that keep our side honest about order. The head of a history is a
 * hash over every entry in it, each entry names the head it was made on, and a
 * device refuses a history that is shorter than, or different from, the
 * furthest point it knows of: what it saw itself, or what the join code carried
 * when it joined. A head moves on by the entry's hash and by whether the entry
 * changes the list of devices, so a device can check a long history from 33
 * bytes per entry and cannot be kept from noticing such a change.
 */
import { concatBytes, SealedError, sha256, sha256Hex } from './bytes';
import { readHeader } from './envelope';

/** A point in a clinic's history: an entry number and the head there. */
export interface Position {
    n: number;
    head: string;
}

/** What one entry adds to the history. */
export interface Step {
    /** SHA-256 of the whole entry. */
    digest: Uint8Array;
    changesDevices: boolean;
}

export const STEP_BYTES = 33;

export const packStep = ({ digest, changesDevices }: Step): Uint8Array =>
    concatBytes([new Uint8Array([changesDevices ? 1 : 0]), digest]);

export function unpackSteps(bytes: Uint8Array): Step[] {
    if (bytes.length % STEP_BYTES) throw new SealedError('The reply was cut short');
    return Array.from({ length: bytes.length / STEP_BYTES }, (_, i) => {
        const at = i * STEP_BYTES;
        return { changesDevices: bytes[at] !== 0, digest: bytes.subarray(at + 1, at + STEP_BYTES) };
    });
}

export async function stepOf(envelope: Uint8Array): Promise<Step> {
    return { digest: await sha256(envelope), changesDevices: readHeader(envelope).r !== undefined };
}

/** The position after one more entry. */
export async function link(position: Position, step: Step): Promise<Position> {
    const before = new TextEncoder().encode(position.head);
    return { n: position.n + 1, head: await sha256Hex(concatBytes([before, packStep(step)])) };
}

/** The position after `envelope`, if it is the entry that follows `position`. */
export async function follow(position: Position, envelope: Uint8Array): Promise<Position> {
    const header = readHeader(envelope);
    if (header.k !== 'entry' || header.n !== position.n + 1) {
        throw new SealedError(`Expected entry ${position.n + 1}, got ${header.k} ${header.n}`);
    }
    if (header.p !== position.head) throw new SealedError(`Entry ${header.n} does not follow entry ${position.n}`);
    return link(position, await stepOf(envelope));
}

/**
 * Twelve digits for two people to compare. Devices that hold the same history
 * show the same ones at the same save number, so a service that shows them
 * different histories is found out.
 */
export async function checkCode(clinic: string, { n, head }: Position): Promise<string> {
    const digest = await sha256(new TextEncoder().encode(`NalamDesk check\n${clinic}\n${n}\n${head}`));
    const value = digest.subarray(0, 6).reduce((total, byte) => total * 256 + byte, 0) % 1e12;
    return String(value).padStart(12, '0').replace(/(\d{4})(?=\d)/g, '$1 ');
}

/** Refuses a position that contradicts the furthest one known. */
export function assertAgrees(position: Position, known: Position) {
    if (position.n === known.n && position.head !== known.head) {
        throw new SealedError('This is a different history from the one this device knows');
    }
}

/** After catching up: the history offered must reach what is known. */
export function assertReaches(position: Position, known: Position) {
    if (position.n < known.n) {
        throw new SealedError(`An old copy was offered: it stops at entry ${position.n}, this device knows of ${known.n}`);
    }
}
