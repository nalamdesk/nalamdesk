/**
 * The rules that keep our side honest about order. The head of a history is a
 * hash over every entry in it, each entry names the head it was made on, and a
 * device refuses a history that is shorter than, or different from, the
 * furthest point it knows of: what it saw itself, or what the join code carried
 * when it joined. A head moves on by the entry's hash alone, so a device can
 * check a long history from 32 bytes per entry.
 */
import { concatBytes, SealedError, sha256, sha256Hex } from './bytes';
import { readHeader } from './envelope';

/** A point in a clinic's history: an entry number and the head there. */
export interface Position {
    n: number;
    head: string;
}

/** The position after the entry whose SHA-256 is `digest`. */
export async function link(position: Position, digest: Uint8Array): Promise<Position> {
    const before = new TextEncoder().encode(position.head);
    return { n: position.n + 1, head: await sha256Hex(concatBytes([before, digest])) };
}

/** The position after `envelope`, if it is the entry that follows `position`. */
export async function follow(position: Position, envelope: Uint8Array): Promise<Position> {
    const header = readHeader(envelope);
    if (header.k !== 'entry' || header.n !== position.n + 1) {
        throw new SealedError(`Expected entry ${position.n + 1}, got ${header.k} ${header.n}`);
    }
    if (header.p !== position.head) throw new SealedError(`Entry ${header.n} does not follow entry ${position.n}`);
    return link(position, await sha256(envelope));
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
