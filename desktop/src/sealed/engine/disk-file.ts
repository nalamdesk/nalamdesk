/**
 * The database file kept on the device instead of in memory, for organisations
 * whose records are too large to hold at once on a phone. Pages are read as
 * they are needed, and each is sealed on its own under a key of this copy's.
 *
 * What a save writes stays in memory until `settle`, which names the point of
 * the history the file has then reached. That goes first to one of two logs,
 * whole, and then to the pages. A crash leaves either log readable: opening
 * writes the newer one out again, which does no harm if it had been. Saves
 * after that point are replayed from the entries the device keeps.
 */
import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import { PAGE_SIZE, PageFile } from './page-file';

/** Bytes kept on this device, read and written without waiting. A browser's private file is one. */
export interface Disk {
    size(): number;
    /** Returns how many bytes there were to read. */
    read(into: Uint8Array, at: number): number;
    write(from: Uint8Array, at: number): void;
    truncate(size: number): void;
    flush(): void;
    close(): void;
}

/** Thrown by a read that `Disks.load` is to fetch. */
export class NotReadYet extends Error {}

export interface Disks {
    pages: Disk;
    logs: [Disk, Disk];
    /** How many pages read before may stay in memory, besides what SQLite keeps itself. */
    cachedPages?: number;
    /**
     * Only on disks that cannot be read without waiting, which nothing is
     * written to. A read that finds nothing fails, and this fetches what it
     * wanted, for the work to be done over. False when nothing was wanted.
     */
    load?(): Promise<boolean>;
}

const NONCE = 12;
const TAG = 16;
const SLOT = NONCE + PAGE_SIZE + TAG;
/** Before a log's sealed part: how long that is. */
const LENGTH = 4;
/** 16 MB, unless the disks say otherwise. */
const CACHED_PAGES = 4096;

const PAGE = 1;
const LOG = 2;
/** What a sealed piece is, and which, so that none can stand in for another. */
const label = (kind: number, index: number) => {
    const bytes = new Uint8Array(9);
    const view = new DataView(bytes.buffer);
    view.setUint8(0, kind);
    view.setBigUint64(1, BigInt(index));
    return bytes;
};

const joined = (...parts: Uint8Array[]) => {
    const all = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let at = 0;
    for (const part of parts) { all.set(part, at); at += part.length; }
    return all;
};

interface Settled {
    /** Counts the logs written; the newer of the two is the one that holds. */
    turn: number;
    pages: number;
    /** What the caller said of this point, as it wrote it. */
    point: string;
    written: number[];
}

export class DiskFile extends PageFile {
    /** Pages changed since the file was last settled. */
    private readonly changed = new Map<number, Uint8Array>();
    /** Pages read or written lately, the longest unused first. */
    private readonly cache = new Map<number, Uint8Array>();
    /** Pages below this are on the disk and still count. */
    private onDisk: number;

    private constructor(private readonly disks: Disks, private readonly key: Uint8Array, private settled: Settled, private readonly cachedPages: number) {
        super();
        this.onDisk = settled.pages;
        this.length = settled.pages * PAGE_SIZE;
    }

    /** What `settle` or `create` was last told, once the file is known to be whole. */
    get point(): string { return this.settled.point; }

    /** How many bytes `settle` would write. */
    get unsettled(): number { return this.changed.size * PAGE_SIZE; }

    /** Null when there is no copy here that can be used. */
    static open(disks: Disks, key: Uint8Array, cachedPages = disks.cachedPages ?? CACHED_PAGES): DiskFile | null {
        const [one, other] = disks.logs.map((log, which) => readLog(log, key, which));
        const newest = one && other ? (one.settled.turn > other.settled.turn ? one : other) : one ?? other;
        if (!newest) return null;
        const { settled, contents } = newest;
        settled.written.forEach((page, i) => writePage(disks.pages, key, page, contents.subarray(i * PAGE_SIZE, (i + 1) * PAGE_SIZE)));
        disks.pages.flush();
        if (disks.pages.size() < settled.pages * SLOT) return null;
        return new DiskFile(disks, key, settled, cachedPages);
    }

    /** Whether a copy was begun here and never finished. */
    static begun(disks: Disks): boolean {
        return disks.logs.every((log) => !log.size()) && disks.pages.size() > 0;
    }

    /**
     * Starts a copy, or goes on with one that was begun under the same key.
     * Its bytes come by the whole page, and until it is finished there is none.
     */
    static start(disks: Disks, key: Uint8Array, goOn = false, cachedPages = disks.cachedPages ?? CACHED_PAGES) {
        for (const log of disks.logs) { log.truncate(0); log.flush(); }
        if (!goOn) disks.pages.truncate(0);
        return {
            /** What was put there before, or null where that is not all there. */
            find(size: number, at: number): Uint8Array | null {
                const bytes = new Uint8Array(size);
                const sealed = new Uint8Array(SLOT);
                for (let done = 0; done < size; done += PAGE_SIZE) {
                    const page = (at + done) / PAGE_SIZE;
                    if (disks.pages.read(sealed, page * SLOT) !== SLOT) return null;
                    try {
                        bytes.set(open(key, label(PAGE, page), sealed), done);
                    } catch {
                        return null;
                    }
                }
                return bytes;
            },
            put(bytes: Uint8Array, at: number) {
                if (bytes.length % PAGE_SIZE) throw new Error('The database is not a whole number of pages');
                for (let done = 0; done < bytes.length; done += PAGE_SIZE) {
                    writePage(disks.pages, key, (at + done) / PAGE_SIZE, bytes.subarray(done, done + PAGE_SIZE));
                }
            },
            finish(point: string, size: number): DiskFile {
                const pages = size / PAGE_SIZE;
                disks.pages.truncate(pages * SLOT);
                disks.pages.flush();
                const settled: Settled = { turn: 0, pages, point, written: [] };
                writeLog(disks.logs[0], key, settled, []);
                return new DiskFile(disks, key, settled, cachedPages);
            }
        };
    }

    static create(disks: Disks, key: Uint8Array, bytes: Uint8Array, point: string, cachedPages?: number): DiskFile {
        const copy = DiskFile.start(disks, key, false, cachedPages);
        copy.put(bytes, 0);
        return copy.finish(point, bytes.length);
    }

    /** Puts what has changed on the disk, as the file at `point`. */
    settle(point: string) {
        if (this.isRecording) throw new Error('A save is being recorded');
        if (this.length % PAGE_SIZE) throw new Error('The database is not a whole number of pages');
        const written = [...this.changed.keys()].sort((a, b) => a - b);
        const contents = written.map((page) => this.changed.get(page)!);
        const settled: Settled = { turn: this.settled.turn + 1, pages: this.length / PAGE_SIZE, point, written };
        writeLog(this.disks.logs[settled.turn % 2], this.key, settled, contents);
        // From here on the log holds it, whatever becomes of the rest.
        this.settled = settled;
        written.forEach((page, i) => writePage(this.disks.pages, this.key, page, contents[i]));
        this.disks.pages.truncate(settled.pages * SLOT);
        this.disks.pages.flush();
        this.onDisk = settled.pages;
        for (const [page, content] of this.changed) this.remember(page, content);
        this.changed.clear();
    }

    bytes(): Uint8Array {
        const all = new Uint8Array(this.length);
        for (let page = 0; page * PAGE_SIZE < this.length; page++) {
            // Not through the cache, which this would empty.
            all.set(this.changed.get(page) ?? this.cache.get(page) ?? this.fetch(page), page * PAGE_SIZE);
        }
        return all;
    }

    page(index: number): Uint8Array {
        return this.whole(index).subarray(0, Math.min(PAGE_SIZE, this.length - index * PAGE_SIZE));
    }

    read(into: Uint8Array, offset: number) {
        this.eachPart(offset, into.length, (page, from, count, at) => into.set(this.whole(page).subarray(from, from + count), at));
    }

    protected put(source: Uint8Array, offset: number) {
        this.eachPart(offset, source.length, (page, from, count, at) =>
            this.writable(page, count === PAGE_SIZE).set(source.subarray(at, at + count), from));
    }

    protected clear(from: number, to: number) {
        this.eachPart(from, to - from, (page, start, count) => this.writable(page, count === PAGE_SIZE).fill(0, start, start + count));
    }

    protected resize(size: number) {
        const pages = Math.ceil(size / PAGE_SIZE);
        this.onDisk = Math.min(this.onDisk, pages);
        if (size >= this.length) return;
        for (const kept of [this.changed, this.cache]) for (const page of kept.keys()) if (page >= pages) kept.delete(page);
    }

    private eachPart(offset: number, length: number, use: (page: number, from: number, count: number, at: number) => void) {
        for (let at = 0; at < length;) {
            const page = Math.floor((offset + at) / PAGE_SIZE);
            const from = (offset + at) % PAGE_SIZE;
            const count = Math.min(PAGE_SIZE - from, length - at);
            use(page, from, count, at);
            at += count;
        }
    }

    private whole(page: number): Uint8Array {
        const changed = this.changed.get(page);
        if (changed) return changed;
        const cached = this.cache.get(page);
        const content = cached ?? this.fetch(page);
        if (cached) this.cache.delete(page);
        this.remember(page, content);
        return content;
    }

    private fetch(page: number): Uint8Array {
        if (page >= this.onDisk) return new Uint8Array(PAGE_SIZE);
        const sealed = new Uint8Array(SLOT);
        // A read that fails says nothing of the page: it may well succeed the next time.
        const found = this.disks.pages.read(sealed, page * SLOT);
        try {
            if (found !== SLOT) throw new Error(`Page ${page} of this device's copy is missing`);
            return open(this.key, label(PAGE, page), sealed);
        } catch (error) {
            // Not this copy again: the next time the records open, it is made anew.
            for (const log of this.disks.logs) log.truncate(0);
            throw error;
        }
    }

    private remember(page: number, content: Uint8Array) {
        this.cache.set(page, content);
        if (this.cache.size > this.cachedPages) this.cache.delete(this.cache.keys().next().value!);
    }

    private writable(page: number, all: boolean): Uint8Array {
        let content = this.changed.get(page);
        if (!content) {
            content = all ? new Uint8Array(PAGE_SIZE) : (this.cache.get(page) ?? this.fetch(page)).slice();
            this.cache.delete(page);
            this.changed.set(page, content);
        }
        return content;
    }
}

function seal(key: Uint8Array, aad: Uint8Array, plain: Uint8Array): Uint8Array {
    const nonce = globalThis.crypto.getRandomValues(new Uint8Array(NONCE));
    return joined(nonce, chacha20poly1305(key, nonce, aad).encrypt(plain));
}

const open = (key: Uint8Array, aad: Uint8Array, sealed: Uint8Array) =>
    chacha20poly1305(key, sealed.subarray(0, NONCE), aad).decrypt(sealed.subarray(NONCE));

function writePage(disk: Disk, key: Uint8Array, page: number, content: Uint8Array) {
    disk.write(seal(key, label(PAGE, page), content), page * SLOT);
}

function writeLog(disk: Disk, key: Uint8Array, settled: Settled, contents: Uint8Array[]) {
    const head = new TextEncoder().encode(JSON.stringify(settled));
    const size = new Uint8Array(LENGTH);
    new DataView(size.buffer).setUint32(0, head.length);
    const sealed = seal(key, label(LOG, settled.turn % 2), joined(size, head, ...contents));
    const length = new Uint8Array(LENGTH);
    new DataView(length.buffer).setUint32(0, sealed.length);
    disk.write(joined(length, sealed), 0);
    disk.truncate(LENGTH + sealed.length);
    disk.flush();
}

/** Null when it is not all there. */
function readLog(disk: Disk, key: Uint8Array, which: number): { settled: Settled; contents: Uint8Array } | null {
    const length = new Uint8Array(LENGTH);
    if (disk.read(length, 0) !== LENGTH) return null;
    const size = new DataView(length.buffer).getUint32(0);
    if (size < NONCE + TAG || size > disk.size() - LENGTH) return null;
    const sealed = new Uint8Array(size);
    if (disk.read(sealed, LENGTH) !== size) return null;
    let plain: Uint8Array;
    try {
        plain = open(key, label(LOG, which), sealed);
    } catch {
        return null;
    }
    const head = LENGTH + new DataView(plain.buffer, plain.byteOffset).getUint32(0);
    return { settled: JSON.parse(new TextDecoder().decode(plain.subarray(LENGTH, head))), contents: plain.subarray(head) };
}
