/**
 * What a device keeps between visits: only sealed bytes, and how far the
 * history it has seen reaches. Without the clinic's key it says nothing.
 */
import type { Devices } from '../../shared/sealed/devices';
import { readHeader } from '../../shared/sealed/envelope';
import type { Position } from '../../shared/sealed/history';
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
    close(): void;
}

export class MemoryStore implements DeviceStore {
    snapshot: Uint8Array | null = null;
    readonly entries = new Map<number, Uint8Array>();
    known: Anchor | null = null;
    waiting: Waiting[] = [];

    async load(): Promise<Stored> {
        const entries = [...this.entries].sort((a, b) => a[0] - b[0]).map(([, envelope]) => envelope);
        return { snapshot: this.snapshot, entries, known: this.known, waiting: [...this.waiting] };
    }

    async putWaiting(waiting: Waiting[]) {
        this.waiting = [...waiting];
    }

    async putSnapshot(envelope: Uint8Array, known: Anchor) {
        this.snapshot = envelope;
        this.known = known;
        const { n } = readHeader(envelope);
        for (const number of this.entries.keys()) if (number <= n - KEPT_BEHIND) this.entries.delete(number);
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
    private constructor(private readonly db: IDBDatabase) { }

    static async open(name: string): Promise<IndexedDbStore> {
        const opening = indexedDB.open(name, 1);
        opening.onupgradeneeded = () => {
            opening.result.createObjectStore('meta');
            opening.result.createObjectStore('entries');
        };
        return new IndexedDbStore(await request(opening));
    }

    async load(): Promise<Stored> {
        const transaction = this.db.transaction(['meta', 'entries']);
        const meta = transaction.objectStore('meta');
        const [snapshot, known, entries, waiting] = await Promise.all([
            request(meta.get('snapshot')),
            request(meta.get('known')),
            request(transaction.objectStore('entries').getAll()),
            request(meta.get('waiting'))
        ]);
        return { snapshot: snapshot ?? null, known: known ?? null, entries, waiting: waiting ?? [] };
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

    async putEntry(n: number, envelope: Uint8Array, known: Anchor) {
        const transaction = this.db.transaction(['meta', 'entries'], 'readwrite');
        transaction.objectStore('entries').put(envelope, n);
        transaction.objectStore('meta').put(known, 'known');
        await done(transaction);
    }

    close() {
        this.db.close();
    }
}
