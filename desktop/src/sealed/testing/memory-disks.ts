/** A device's disk, made up in memory. For specs only. */
import type { Disk, Disks } from '../engine/disk-file';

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

export const memoryDisks = (): Disks & { pages: MemoryDisk; logs: [MemoryDisk, MemoryDisk] } =>
    ({ pages: new MemoryDisk(), logs: [new MemoryDisk(), new MemoryDisk()] });
