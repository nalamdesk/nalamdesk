/** A device's disk, made up in memory. For specs only. */
import { type Disk, type Disks, NotReadYet } from '../engine/disk-file';

export class MemoryDisk implements Disk {
    bytes = new Uint8Array(0);
    private length = 0;

    size() { return this.length; }
    read(into: Uint8Array, at: number) {
        const have = this.bytes.subarray(at, Math.min(at + into.length, this.length));
        into.set(have);
        return have.length;
    }
    write(from: Uint8Array, at: number) {
        if (at + from.length > this.length) this.truncate(at + from.length);
        this.bytes.set(from, at);
    }
    truncate(size: number) {
        if (size > this.bytes.length) {
            const next = new Uint8Array(Math.ceil(size * 1.5));
            next.set(this.bytes.subarray(0, this.length));
            this.bytes = next;
        }
        this.bytes.fill(0, Math.min(size, this.length), Math.max(size, this.length));
        this.length = size;
    }
    flush() { /* nothing is held back */ }
    close() { /* nothing is held open */ }
}

/** The same disks where they cannot be read at once, as in the page's service worker. */
export function laterDisks(disks: Disks): Disks & { loads: number } {
    const there = new Set<number>();
    const wanted = new Set<number>();
    const written = new Map<number, Uint8Array>();
    const refuse = () => { throw new Error('Nothing is written here'); };
    const never: Disk = { ...bound(disks.logs[0]), write: refuse, truncate: () => undefined, flush: () => undefined };
    const later = {
        loads: 0,
        pages: {
            ...bound(disks.pages), truncate: () => undefined, flush: () => undefined,
            read(into: Uint8Array, at: number) {
                const own = written.get(at);
                if (own) { into.set(own); return own.length; }
                if (!there.has(at)) { wanted.add(at); throw new NotReadYet('Not there yet'); }
                return disks.pages.read(into, at);
            },
            write(from: Uint8Array, at: number) { written.set(at, from.slice()); }
        },
        logs: disks.logs.map((log) => ({ ...never, ...{ size: () => log.size(), read: (into: Uint8Array, at: number) => log.read(into, at) } })) as [Disk, Disk],
        async load() {
            if (!wanted.size) return false;
            later.loads++;
            for (const at of wanted) there.add(at);
            wanted.clear();
            return true;
        }
    };
    return later;
}
const bound = (disk: Disk): Disk => ({
    size: () => disk.size(), read: (into, at) => disk.read(into, at), write: (from, at) => disk.write(from, at),
    truncate: (size) => disk.truncate(size), flush: () => disk.flush(), close: () => undefined
});

export const memoryDisks = (): Disks & { pages: MemoryDisk; logs: [MemoryDisk, MemoryDisk] } =>
    ({ pages: new MemoryDisk(), logs: [new MemoryDisk(), new MemoryDisk()] });
