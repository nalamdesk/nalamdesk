/** A device's place for the database itself: files private to these pages, which a worker can read at once. */
import { type Disk, type Disks, NotReadYet } from '../engine/disk-file';
import { PAGE_SIZE } from '../engine/page-file';

/** The last page to hold them may be a moment in letting go. */
const TRIES = 20;
const BETWEEN_MS = 150;

/**
 * Screens that go through every visit read much of the database, and unsealing
 * it each time takes seconds in a large one. So a thirty-second part of the
 * device's memory may go to it: 256 MB on most computers, 64 MB on a small
 * phone. Browsers that do not say how much there is get 128 MB.
 */
const PAGES_PER_GB = 1024 ** 3 / 32 / PAGE_SIZE;
const cachedPages = () => ((navigator as { deviceMemory?: number }).deviceMemory ?? 4) * PAGES_PER_GB;

type Handle = {
    getSize(): number; read(into: Uint8Array, options: { at: number }): number; write(from: Uint8Array, options: { at: number }): number;
    truncate(size: number): void; flush(): void; close(): void;
};

const diskOf = (handle: Handle): Disk => ({
    size: () => handle.getSize(),
    read: (into, at) => handle.read(into, { at }),
    write: (from, at) => {
        if (handle.write(from, { at }) !== from.length) throw new Error('This device has no space left');
    },
    truncate: (size) => handle.truncate(size),
    flush: () => handle.flush(),
    close: () => handle.close()
});

/** Null where the browser has no such files, as in some private windows: the database is then held in memory. */
export async function openDisks(name: string): Promise<Disks | null> {
    const handles: Handle[] = [];
    try {
        const folder = await (await navigator.storage.getDirectory()).getDirectoryHandle(name, { create: true });
        for (const file of ['pages', 'log-0', 'log-1']) {
            const entry: any = await folder.getFileHandle(file, { create: true });
            handles.push(await opened(entry));
        }
        // Older browsers answer this one later, which SQLite cannot wait for.
        if (typeof handles[0].getSize() !== 'number') throw new Error('This browser reads its files too late');
        const [pages, one, other] = handles.map(diskOf);
        return { pages, logs: [one, other], cachedPages: Math.min(cachedPages(), 8 * PAGES_PER_GB) };
    } catch (error) {
        for (const handle of handles) handle.close();
        console.warn('[sealed] the records are held in memory on this device', error);
        return null;
    }
}

/** As much as is read at a time, doubled while reads go on where the last ended, up to 8 MB. */
const CHUNK = 64 * 1024;
const MOST_CHUNKS = 128;
/** What may be held of the database. Work that wants more is left for a page. */
const MOST_HELD = 96 * 1024 * 1024;

/**
 * The same files for a service worker, which can neither open them at once nor
 * write to them: see `load` in `Disks`. Null where this device has none, which
 * only a page may make. Nobody else may have them open.
 */
export async function laterDisks(name: string): Promise<Disks | null> {
    let files: Blob[];
    try {
        const folder = await (await navigator.storage.getDirectory()).getDirectoryHandle(name);
        files = await Promise.all(['pages', 'log-0', 'log-1'].map(async (file) => (await folder.getFileHandle(file)).getFile()));
    } catch (error) {
        console.warn('[sealed] there is no copy to read here', error);
        return null;
    }
    const refused = () => { throw new Error('Nothing is written here'); };
    const ignored = () => undefined;
    const whole = async (file: Blob): Promise<Disk> => {
        const bytes = new Uint8Array(await file.arrayBuffer());
        return {
            size: () => bytes.length, write: refused, truncate: ignored, flush: ignored, close: ignored,
            read(into, at) {
                const found = bytes.subarray(at, at + into.length);
                into.set(found);
                return found.length;
            }
        };
    };

    const [pages] = files;
    const logs = await Promise.all([whole(files[1]), whole(files[2])]);
    const chunks = new Map<number, Uint8Array>();
    const wanted = new Set<number>();
    /** Pages of the newest log, which `DiskFile` writes out as it opens. */
    const over = new Map<number, Uint8Array>();
    let size = pages.size;
    let next = -1;
    let ahead = 1;
    return {
        logs: logs as [Disk, Disk],
        cachedPages: 2048,
        pages: {
            size: () => size, truncate: ignored, flush: ignored, close: ignored,
            write(from, at) {
                over.set(at, from.slice());
                size = Math.max(size, at + from.length);
            },
            read(into, at) {
                const own = over.get(at);
                if (own) {
                    into.set(own);
                    return own.length;
                }
                const end = Math.min(at + into.length, pages.size);
                let missing = false;
                for (let from = at; from < end;) {
                    const index = Math.floor(from / CHUNK);
                    const chunk = chunks.get(index);
                    const to = Math.min(end, (index + 1) * CHUNK);
                    if (chunk) into.set(chunk.subarray(from - index * CHUNK, to - index * CHUNK), from - at);
                    else {
                        wanted.add(index);
                        missing = true;
                    }
                    from = to;
                }
                if (missing) throw new NotReadYet('This part of the records is not read yet');
                return Math.max(0, end - at);
            }
        },
        async load() {
            if (!wanted.size) return false;
            const first = Math.min(...wanted);
            ahead = first === next ? Math.min(ahead * 2, MOST_CHUNKS) : 1;
            const last = Math.max(...wanted);
            for (const index of [...wanted, ...Array.from({ length: ahead - 1 }, (_, i) => last + 1 + i)]) {
                if (chunks.has(index) || index * CHUNK >= pages.size) continue;
                if (chunks.size * CHUNK > MOST_HELD) throw new Error('This needs more of the records than can be read with NalamDesk closed');
                chunks.set(index, new Uint8Array(await pages.slice(index * CHUNK, (index + 1) * CHUNK).arrayBuffer()));
            }
            next = last + ahead;
            wanted.clear();
            return true;
        }
    };
}

async function opened(entry: { createSyncAccessHandle(): Promise<Handle> }): Promise<Handle> {
    for (let attempt = 1; ; attempt++) {
        try {
            return await entry.createSyncAccessHandle();
        } catch (error: any) {
            if (error?.name !== 'NoModificationAllowedError' || attempt === TRIES) throw error;
            await new Promise((resolve) => setTimeout(resolve, BETWEEN_MS));
        }
    }
}

export async function deleteDisks(name: string): Promise<void> {
    try {
        await (await navigator.storage.getDirectory()).removeEntry(name, { recursive: true });
    } catch (error: any) {
        // Never made, or a browser that has none.
        if (!['NotFoundError', 'SecurityError', 'TypeError', 'NotSupportedError'].includes(error?.name)) throw error;
    }
}
