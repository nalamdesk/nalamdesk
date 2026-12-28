/** The database as the parts of a copy: naming its blocks, and fetching those of another device's. */
import { BLOCK_BYTES, blocksIn, PartSealer } from '../../shared/sealed/parts';
import type { PageFile } from '../engine/page-file';
import { type JournalClient, JournalError, Unreachable } from './journal-client';

/** Parts asked for at once. */
const FETCHED_AT_ONCE = 6;

export function blockOf(file: PageFile, index: number): Uint8Array {
    const from = index * BLOCK_BYTES;
    const block = new Uint8Array(Math.min(BLOCK_BYTES, file.size - from));
    file.read(block, from);
    return block;
}

/** The name of each block, or null when more than `limit` still had none. The file remembers them until a block changes. */
export async function nameBlocks(file: PageFile, sealer: PartSealer, limit = Infinity): Promise<string[] | null> {
    const names: string[] = [];
    let named = 0;
    for (let index = 0; index < blocksIn(file.size); index++) {
        const noted = file.notes.get(index);
        if (noted?.startsWith(sealer.mark)) {
            names.push(noted.slice(sealer.mark.length));
            continue;
        }
        if (named++ >= limit) return null;
        const name = await sealer.name(blockOf(file, index));
        noteName(file, sealer, index, name);
        names.push(name);
    }
    return names;
}

/** Names go with the key they were made under. */
export const noteName = (file: PageFile, sealer: PartSealer, index: number, name: string) => file.notes.set(index, sealer.mark + name);

/** How long before a part is asked for again while the service cannot be reached. */
const AGAIN_MS = 3000;

/** The blocks with those names, in order, a few of them on their way at a time. With `cutOff` it waits for a lost connection, and says so. */
export async function* fetchParts(
    journal: JournalClient, sealer: PartSealer, names: string[], cutOff?: () => void
): AsyncGenerator<Uint8Array> {
    let stopped = false;
    const fetched = async (name: string): Promise<Uint8Array> => {
        for (;;) {
            try {
                return await journal.part(name);
            } catch (error) {
                const passing = error instanceof Unreachable || (error instanceof JournalError && [502, 503, 504].includes(error.status));
                if (!cutOff || stopped || !passing) throw error;
                cutOff();
                await new Promise((resolve) => setTimeout(resolve, AGAIN_MS));
            }
        }
    };
    const coming: Promise<Uint8Array>[] = [];
    let next = 0;
    try {
        while (next < names.length || coming.length) {
            while (next < names.length && coming.length < FETCHED_AT_ONCE) {
                const name = names[next++];
                const block = fetched(name).then((sealed) => sealer.open(name, sealed));
                // Should an earlier one fail, nobody waits for this one.
                block.catch(() => undefined);
                coming.push(block);
            }
            yield await coming.shift()!;
        }
    } finally {
        stopped = true;
    }
}
