/** A device's place for the database itself: files private to these pages, which a worker can read at once. */
import type { Disk, Disks } from '../engine/disk-file';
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
