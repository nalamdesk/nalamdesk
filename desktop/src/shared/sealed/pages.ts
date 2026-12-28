/**
 * What an entry holds: the pages one save changed, each as the difference from
 * what it held before (so that it packs small), and a hash of what they must
 * hold afterwards.
 */
import { compress, decompress, SealedError, sha256 } from './bytes';
import { MAX_DATABASE, MAX_WHOLE_DATABASE } from './envelope';

export const PAGE_SIZE = 4096;

/** The parts of the engine's `PageFile` that saves are read from and applied to. */
export interface Pages {
    readonly size: number;
    page(index: number): Uint8Array;
    write(source: Uint8Array, offset: number): void;
    truncate(size: number): void;
}

export interface Changes {
    sizeBefore: number;
    sizeAfter: number;
    pages: Array<{ page: number; before: Uint8Array | null }>;
}

const HASH = 32;
const HEAD = 12 + HASH;

const difference = (a: Uint8Array, b: Uint8Array) => a.map((value, i) => value ^ b[i]);

async function hashPages(pages: Uint8Array[]): Promise<Uint8Array> {
    const all = new Uint8Array(pages.length * PAGE_SIZE);
    pages.forEach((page, i) => all.set(page, i * PAGE_SIZE));
    return sha256(all);
}

/** Packs a recorded save. `file` holds the database as the save left it. */
export async function packChanges(file: Pages, changes: Changes): Promise<Uint8Array> {
    const { pages, sizeBefore, sizeAfter } = changes;
    if (sizeAfter !== file.size || sizeAfter % PAGE_SIZE || sizeBefore % PAGE_SIZE) {
        throw new SealedError('The database is not a whole number of pages');
    }
    const body = new Uint8Array(HEAD + pages.length * (4 + PAGE_SIZE));
    const view = new DataView(body.buffer);
    view.setUint32(0, sizeBefore / PAGE_SIZE);
    view.setUint32(4, sizeAfter / PAGE_SIZE);
    view.setUint32(8, pages.length);
    const after = pages.map(({ page }) => file.page(page));
    body.set(await hashPages(after), 12);
    pages.forEach(({ page, before }, i) => {
        view.setUint32(HEAD + i * 4, page);
        body.set(before ? difference(after[i], before) : after[i], HEAD + pages.length * 4 + i * PAGE_SIZE);
    });
    return compress(body);
}

/** Applies a packed save, or refuses it and leaves the file as it was. */
export async function applyChanges(file: Pages, packed: Uint8Array): Promise<void> {
    const damaged = () => new SealedError('The save does not fit this database');
    const body = await decompress(packed, MAX_WHOLE_DATABASE);
    if (body.length < HEAD) throw damaged();
    const view = new DataView(body.buffer, body.byteOffset);
    const sizeBefore = view.getUint32(0) * PAGE_SIZE;
    const sizeAfter = view.getUint32(4) * PAGE_SIZE;
    const count = view.getUint32(8);
    if (sizeBefore !== file.size || sizeAfter > MAX_DATABASE || body.length !== HEAD + count * (4 + PAGE_SIZE)) throw damaged();

    const pages: Array<{ index: number; content: Uint8Array }> = [];
    let previous = -1;
    for (let i = 0; i < count; i++) {
        const index = view.getUint32(HEAD + i * 4);
        if (index <= previous || index * PAGE_SIZE >= sizeAfter) throw damaged();
        previous = index;
        const from = HEAD + count * 4 + i * PAGE_SIZE;
        const data = body.subarray(from, from + PAGE_SIZE);
        pages.push({ index, content: index * PAGE_SIZE < sizeBefore ? difference(file.page(index), data) : data });
    }
    // Checked before anything is written.
    const expected = body.subarray(12, HEAD);
    const actual = await hashPages(pages.map((p) => p.content));
    if (actual.some((byte, i) => byte !== expected[i])) throw damaged();

    file.truncate(sizeAfter);
    for (const { index, content } of pages) file.write(content, index * PAGE_SIZE);
}
