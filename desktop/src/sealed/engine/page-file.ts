/**
 * The database file of the browser engine. It remembers what each page held
 * before a save first wrote to it, so the save can be sent on page by page, or
 * taken back. `MemoryFile` is one block of memory; `disk-file.ts` keeps the
 * pages on the device instead.
 */
import { BLOCK_BYTES } from '../../shared/sealed/parts';

export const PAGE_SIZE = 4096;

/** A page a save wrote to, with what it held before (null: the page is new). */
export interface ChangedPage {
    page: number;
    before: Uint8Array | null;
}

export interface PageChanges {
    sizeBefore: number;
    sizeAfter: number;
    /** Ascending; only pages inside `sizeAfter` whose content differs. */
    pages: ChangedPage[];
    /** Every page touched, including ones cut off by a shrink, for `undo`. */
    touched: Map<number, Uint8Array | null>;
}

interface Recording {
    size: number;
    before: Map<number, Uint8Array | null>;
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((value, i) => value === b[i]);

export abstract class PageFile {
    protected length = 0;
    private recording: Recording | null = null;
    /** What a caller has noted of a block of the file, forgotten once anything in it changes. */
    readonly notes = new Map<number, string>();

    get size() { return this.length; }

    /** The whole file. Copy it before the next write if it must last. */
    abstract bytes(): Uint8Array;

    /** One page, as far as the file reaches. Copy it before the next write if it must last. */
    abstract page(index: number): Uint8Array;

    /** Fills `into` with what is at `offset`, which must be inside the file. */
    abstract read(into: Uint8Array, offset: number): void;

    protected abstract put(source: Uint8Array, offset: number): void;
    protected abstract clear(from: number, to: number): void;
    /** Makes room for `size` bytes, or lets go of what is past it. */
    protected abstract resize(size: number): void;

    record() {
        if (this.recording) throw new Error('A save is already being recorded');
        this.recording = { size: this.length, before: new Map() };
    }

    get isRecording() { return this.recording !== null; }

    write(source: Uint8Array, offset: number) {
        const end = offset + source.length;
        this.forget(Math.min(offset, this.length), end);
        if (end > this.length) this.resize(end);
        this.note(offset, end);
        // A write past the end leaves a gap that must read as zeroes, not as
        // whatever the file held before it was cut short.
        if (offset > this.length) {
            this.note(this.length, offset);
            this.clear(this.length, offset);
        }
        this.put(source, offset);
        if (end > this.length) this.length = end;
    }

    truncate(size: number) {
        this.forget(Math.min(size, this.length), Math.max(size, this.length));
        if (size < this.length) {
            this.note(size, this.length);
            this.resize(size);
        } else if (size > this.length) {
            this.resize(size);
            this.note(this.length, size);
            this.clear(this.length, size);
        }
        this.length = size;
    }

    /** Ends the recording: what changed, or null when nothing did. */
    takeChanges(): PageChanges | null {
        const recording = this.recording;
        if (!recording) throw new Error('No save is being recorded');
        this.recording = null;
        const pages: ChangedPage[] = [];
        for (const [index, before] of [...recording.before].sort((a, b) => a[0] - b[0])) {
            if (index * PAGE_SIZE >= this.length) continue;
            if (before && sameBytes(before, this.page(index))) continue;
            pages.push({ page: index, before });
        }
        if (!pages.length && this.length === recording.size) return null;
        return { sizeBefore: recording.size, sizeAfter: this.length, pages, touched: recording.before };
    }

    /** Puts the file back as it was before the recorded save. */
    undo(changes: PageChanges) {
        this.forget(Math.min(this.length, changes.sizeBefore), Math.max(this.length, changes.sizeBefore));
        this.resize(changes.sizeBefore);
        this.length = changes.sizeBefore;
        for (const [index, before] of changes.touched) {
            this.forget(index * PAGE_SIZE, (index + 1) * PAGE_SIZE);
            if (before) this.put(before, index * PAGE_SIZE);
        }
    }

    private forget(from: number, to: number) {
        for (let block = Math.floor(from / BLOCK_BYTES); block * BLOCK_BYTES < to; block++) this.notes.delete(block);
    }

    private note(from: number, to: number) {
        const recording = this.recording;
        if (!recording) return;
        for (let index = Math.floor(from / PAGE_SIZE); index * PAGE_SIZE < to; index++) {
            if (recording.before.has(index)) continue;
            recording.before.set(index, index * PAGE_SIZE < recording.size ? this.page(index).slice() : null);
        }
    }
}

export class MemoryFile extends PageFile {
    private buffer: Uint8Array;

    constructor(bytes?: Uint8Array) {
        super();
        this.buffer = bytes ? bytes.slice() : new Uint8Array(0);
        this.length = this.buffer.length;
    }

    /** Without copying it, so nothing else may write to it after. */
    static holding(bytes: Uint8Array): MemoryFile {
        const file = new MemoryFile();
        file.buffer = bytes;
        file.length = bytes.length;
        return file;
    }

    /** A view. */
    bytes(): Uint8Array { return this.buffer.subarray(0, this.length); }

    page(index: number): Uint8Array {
        return this.buffer.subarray(index * PAGE_SIZE, Math.min((index + 1) * PAGE_SIZE, this.length));
    }

    read(into: Uint8Array, offset: number) {
        into.set(this.buffer.subarray(offset, offset + into.length));
    }

    protected put(source: Uint8Array, offset: number) {
        this.buffer.set(source, offset);
    }

    protected clear(from: number, to: number) {
        this.buffer.fill(0, from, to);
    }

    protected resize(size: number) {
        if (this.buffer.length >= size) return;
        const next = new Uint8Array(Math.max(size, Math.ceil(this.buffer.length * 1.25), 1 << 20));
        next.set(this.buffer.subarray(0, this.length));
        this.buffer = next;
    }
}
