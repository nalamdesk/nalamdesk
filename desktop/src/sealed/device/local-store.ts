/**
 * What a device keeps between visits: only sealed bytes, and how far the
 * history it has seen reaches. Without the clinic's key it says nothing.
 */
import type { Devices } from '../../shared/sealed/devices';
import { readHeader } from '../../shared/sealed/envelope';
import type { Position } from '../../shared/sealed/history';
import type { Disks } from '../engine/disk-file';
import type { Waiting } from '../offline/waiting';

/** The furthest point of the history a device knows, and the devices there. */
export type Anchor = Position & Devices & {
    /** Later clinic keys, by epoch, each still sealed to this device's own key. */
    wraps: Record<number, Uint8Array>;
};

/**
 * How many entries a device keeps from before its snapshot, to give back to a
 * journal restored from an older copy.
 */
export const KEPT_BEHIND = 200;

export interface Stored {
    snapshot: Uint8Array | null;
    /** Entries kept, oldest first: those after the snapshot, and some before it. */
    entries: Uint8Array[];
    known: Anchor | null;
    /** Saves not yet joined, oldest first. */
    waiting?: Waiting[];
    /** What the database on `disks` is sealed under, itself sealed with the clinic's key. */
    diskKey?: Uint8Array | null;
}

/** Where a device keeps the database itself, so that it need not be held in memory. */
export interface DiskStore {
    disks: Disks;
    /** Saved before the database is written under it. */
    putDiskKey(sealed: Uint8Array, known: Anchor): Promise<void>;
    /** The database on the disks has reached entry `n`: drops the snapshot, and the entries long before it. */
    putSettled(n: number, known: Anchor): Promise<void>;
}

export interface DeviceStore {
    load(): Promise<Stored>;
    /** Replaces the snapshot and drops the entries long before it. */
    putSnapshot(envelope: Uint8Array, known: Anchor): Promise<void>;
    /** `known` is saved with what it covers, so the one never outruns the other. */
    putEntry(n: number, envelope: Uint8Array, known: Anchor): Promise<void>;
    /**
     * Replaces the whole list, so that it is never half written. A store
     * without it belongs to a device that never saves apart.
     */
    putWaiting?(waiting: Waiting[]): Promise<void>;
    /** Without it, the device keeps the sealed snapshot and holds the database in memory. */
    disk?: DiskStore;
    close(): void;
}

export class MemoryStore implements DeviceStore {
    snapshot: Uint8Array | null = null;
    readonly entries = new Map<number, Uint8Array>();
    known: Anchor | null = null;
    waiting: Waiting[] = [];
    diskKey: Uint8Array | null = null;
    readonly disk?: DiskStore;

    constructor(disks?: Disks) {
        if (!disks) return;
        this.disk = {
            disks,
            putDiskKey: async (sealed, known) => { this.diskKey = sealed; this.known = known; },
            putSettled: async (n, known) => {
                this.snapshot = null;
                this.known = known;
                this.dropBefore(n);
            }
        };
    }

    private dropBefore(n: number) {
        for (const number of this.entries.keys()) if (number <= n - KEPT_BEHIND) this.entries.delete(number);
    }

    async load(): Promise<Stored> {
        const entries = [...this.entries].sort((a, b) => a[0] - b[0]).map(([, envelope]) => envelope);
        return { snapshot: this.snapshot, entries, known: this.known, waiting: [...this.waiting], diskKey: this.diskKey };
    }

    async putWaiting(waiting: Waiting[]) {
        this.waiting = [...waiting];
    }

    async putSnapshot(envelope: Uint8Array, known: Anchor) {
        this.snapshot = envelope;
        this.known = known;
        this.dropBefore(readHeader(envelope).n);
    }

    async putEntry(n: number, envelope: Uint8Array, known: Anchor) {
        this.entries.set(n, envelope);
        this.known = known;
    }

    close() { /* nothing is held open */ }
}

const request = <T>(wanted: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
    wanted.onsuccess = () => resolve(wanted.result);
    wanted.onerror = () => reject(wanted.error);
});

const done = (transaction: IDBTransaction) => new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
});

export const deleteDatabase = (name: string) => request(indexedDB.deleteDatabase(name)).then(() => undefined);

export class IndexedDbStore implements DeviceStore {
    readonly disk?: DiskStore;

    private constructor(private readonly db: IDBDatabase, disks: Disks | null) {
        if (disks) this.disk = { disks, putDiskKey: (sealed, known) => this.putDiskKey(sealed, known), putSettled: (n, known) => this.putSettled(n, known) };
    }

    static async open(name: string, disks: Disks | null = null): Promise<IndexedDbStore> {
        const opening = indexedDB.open(name, 1);
        opening.onupgradeneeded = () => {
            opening.result.createObjectStore('meta');
            opening.result.createObjectStore('entries');
        };
        return new IndexedDbStore(await request(opening), disks);
    }

    async load(): Promise<Stored> {
        const transaction = this.db.transaction(['meta', 'entries']);
        const meta = transaction.objectStore('meta');
        const [snapshot, known, entries, waiting, diskKey] = await Promise.all([
            request(meta.get('snapshot')),
            request(meta.get('known')),
            request(transaction.objectStore('entries').getAll()),
            request(meta.get('waiting')),
            request(meta.get('diskKey'))
        ]);
        return { snapshot: snapshot ?? null, known: known ?? null, entries, waiting: waiting ?? [], diskKey: diskKey ?? null };
    }

    async putWaiting(waiting: Waiting[]) {
        const transaction = this.db.transaction(['meta'], 'readwrite');
        transaction.objectStore('meta').put(waiting, 'waiting');
        await done(transaction);
    }

    async putSnapshot(envelope: Uint8Array, known: Anchor) {
        const transaction = this.db.transaction(['meta', 'entries'], 'readwrite');
        transaction.objectStore('meta').put(envelope, 'snapshot');
        transaction.objectStore('meta').put(known, 'known');
        transaction.objectStore('entries').delete(IDBKeyRange.upperBound(readHeader(envelope).n - KEPT_BEHIND));
        await done(transaction);
    }

    private async putDiskKey(sealed: Uint8Array, known: Anchor) {
        const transaction = this.db.transaction(['meta'], 'readwrite');
        transaction.objectStore('meta').put(sealed, 'diskKey');
        transaction.objectStore('meta').put(known, 'known');
        await done(transaction);
    }

    private async putSettled(n: number, known: Anchor) {
        const transaction = this.db.transaction(['meta', 'entries'], 'readwrite');
        transaction.objectStore('meta').delete('snapshot');
        transaction.objectStore('meta').put(known, 'known');
        transaction.objectStore('entries').delete(IDBKeyRange.upperBound(n - KEPT_BEHIND));
        await done(transaction);
    }

    async putEntry(n: number, envelope: Uint8Array, known: Anchor) {
        const transaction = this.db.transaction(['meta', 'entries'], 'readwrite');
        transaction.objectStore('entries').put(envelope, n);
        transaction.objectStore('meta').put(known, 'known');
        await done(transaction);
    }

    close() {
        this.db.close();
        if (this.disk) for (const disk of [this.disk.disks.pages, ...this.disk.disks.logs]) disk.close();
    }
}
