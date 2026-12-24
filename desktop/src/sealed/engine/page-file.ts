/**
 * The database file of the browser engine: a growable block of memory that
 * remembers what each page held before a save first wrote to it, so the save
 * can be sent on page by page, or taken back.
 */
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

export class PageFile {
    private buffer: Uint8Array;
    private length: number;
    private recording: Recording | null = null;

    constructor(bytes?: Uint8Array) {
        this.buffer = bytes ? bytes.slice() : new Uint8Array(0);
        this.length = this.buffer.length;
    }

    get size() { return this.length; }

    /** The whole file. A view: copy it before the next write if it must last. */
    bytes(): Uint8Array { return this.buffer.subarray(0, this.length); }

    /** One page, as far as the file reaches. A view. */
    page(index: number): Uint8Array {
        return this.buffer.subarray(index * PAGE_SIZE, Math.min((index + 1) * PAGE_SIZE, this.length));
    }

    record() {
        if (this.recording) throw new Error('A save is already being recorded');
        this.recording = { size: this.length, before: new Map() };
    }

    get isRecording() { return this.recording !== null; }

    write(source: Uint8Array, offset: number) {
        const end = offset + source.length;
        this.reserve(end);
        this.note(offset, end);
        // A write past the end leaves a gap that must read as zeroes, not as
        // whatever the file held before it was cut short.
        if (offset > this.length) {
            this.note(this.length, offset);
            this.buffer.fill(0, this.length, offset);
        }
        this.buffer.set(source, offset);
        if (end > this.length) this.length = end;
    }

    truncate(size: number) {
        if (size < this.length) {
            this.note(size, this.length);
        } else if (size > this.length) {
            this.reserve(size);
            this.note(this.length, size);
            this.buffer.fill(0, this.length, size);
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
        this.reserve(changes.sizeBefore);
        this.length = changes.sizeBefore;
        for (const [index, before] of changes.touched) {
            if (before) this.buffer.set(before, index * PAGE_SIZE);
        }
    }

    private note(from: number, to: number) {
        const recording = this.recording;
        if (!recording) return;
        for (let index = Math.floor(from / PAGE_SIZE); index * PAGE_SIZE < to; index++) {
            if (recording.before.has(index)) continue;
            const start = index * PAGE_SIZE;
            recording.before.set(index, start < recording.size
                ? this.buffer.slice(start, Math.min(start + PAGE_SIZE, recording.size))
                : null);
        }
    }

    private reserve(size: number) {
        if (this.buffer.length >= size) return;
        const next = new Uint8Array(Math.max(size, Math.ceil(this.buffer.length * 1.25), 1 << 20));
        next.set(this.buffer.subarray(0, this.length));
        this.buffer = next;
    }
}
