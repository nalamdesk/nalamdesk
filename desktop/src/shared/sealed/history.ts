/**
 * The rules that keep our side honest about order. Every entry names the hash
 * of the one before it, and a device refuses a history that is shorter than,
 * or different from, the furthest point it knows of: what it saw itself, or
 * what the join code carried when it joined.
 */
import { SealedError, sha256Hex } from './bytes';
import { readHeader } from './envelope';

/** A point in a clinic's history: an entry number and that entry's hash. */
export interface Position {
    n: number;
    head: string;
}

/** The position after `envelope`, if it is the entry that follows `position`. */
export async function follow(position: Position, envelope: Uint8Array): Promise<Position> {
    const header = readHeader(envelope);
    if (header.k !== 'entry' || header.n !== position.n + 1) {
        throw new SealedError(`Expected entry ${position.n + 1}, got ${header.k} ${header.n}`);
    }
    if (header.p !== position.head) throw new SealedError(`Entry ${header.n} does not follow entry ${position.n}`);
    return { n: header.n, head: await sha256Hex(envelope) };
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
