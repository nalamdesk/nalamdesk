/**
 * Puts each clinic's sealed saves in one order. It holds no clinic key: it
 * reads only an envelope's header, and checks that an approved device signed it
 * and that it follows the entry before.
 */
import { sha256Hex } from '../../shared/sealed/bytes';
import { EnvelopeKind, NO_ENTRY, readHeader, Roster, verifySignature } from '../../shared/sealed/envelope';
import { importRoster } from '../../shared/sealed/ticket';
import { JournalStore } from './store';

/** How long a device that lost a race has the next number to itself. */
export const TURN_MS = 5000;
/** A reply carries at least one entry, and no more once past this. */
const PAGE_BYTES = 8 * 1024 * 1024;

export class Refused extends Error {
    constructor(message: string, readonly status: number) {
        super(message);
    }
}

type Listener = (envelope: Uint8Array) => void;

interface Waiter {
    device: string;
    go: () => void;
}

interface Clinic {
    id: string;
    roster: Roster;
    last: number;
    head: string;
    /** Writes run one at a time. */
    tail: Promise<unknown>;
    listeners: Set<Listener>;
    waiting: Waiter[];
    holder: { device: string; timer: NodeJS.Timeout } | null;
}

export class Journal {
    private readonly clinics = new Map<string, Promise<Clinic | null>>();

    constructor(private readonly store: JournalStore, private readonly turnMs = TURN_MS) { }

    /** Null for a clinic that does not exist. */
    clinic(id: string): Promise<Clinic | null> {
        let clinic = this.clinics.get(id);
        if (!clinic) {
            clinic = this.load(id);
            this.clinics.set(id, clinic);
            // Not remembered: it may be registered later, or the disk may recover.
            clinic.then((found) => { if (!found) this.clinics.delete(id); }, () => this.clinics.delete(id));
        }
        return clinic;
    }

    private async load(id: string): Promise<Clinic | null> {
        const devices = await this.store.devices(id);
        if (!devices) return null;
        const last = await this.store.lastEntry(id);
        const head = last ? await sha256Hex(await this.store.entry(id, last)) : NO_ENTRY;
        return { id, roster: await importRoster(devices), last, head, tail: Promise.resolve(), listeners: new Set(), waiting: [], holder: null };
    }

    private async check(clinic: Clinic, envelope: Uint8Array, kind: EnvelopeKind, device: string) {
        let header;
        try {
            header = readHeader(envelope);
        } catch {
            throw new Refused('Not a sealed envelope', 400);
        }
        if (header.k !== kind || header.c !== clinic.id || header.d !== device) throw new Refused('The header does not match the request', 400);
        if (!await verifySignature(envelope, clinic.roster[device])) throw new Refused('The signature does not match', 400);
        return header;
    }

    /**
     * Takes the next entry. `'taken'` means another entry holds that number, or
     * another device has the turn: the sender catches up and runs its save again.
     */
    async append(clinic: Clinic, envelope: Uint8Array, device: string): Promise<'stored' | 'taken'> {
        const header = await this.check(clinic, envelope, 'entry', device);
        const work = clinic.tail.then(async () => {
            // A retry of an entry whose reply was lost.
            if (header.n <= clinic.last) {
                return (await this.store.entry(clinic.id, header.n)).equals(envelope) ? 'stored' : 'taken';
            }
            if (clinic.holder && clinic.holder.device !== device) return 'taken';
            if (header.n !== clinic.last + 1 || header.p !== clinic.head) return 'taken';
            if (!await this.store.addEntry(clinic.id, header.n, envelope)) return 'taken';
            clinic.last = header.n;
            clinic.head = await sha256Hex(envelope);
            this.endTurn(clinic);
            for (const listener of clinic.listeners) listener(envelope);
            return 'stored';
        });
        clinic.tail = work.catch(() => undefined);
        return work;
    }

    /** The entries after `after`, oldest first; fewer than all when they are large. */
    async entriesAfter(clinic: Clinic, after: number): Promise<Uint8Array[]> {
        const entries: Uint8Array[] = [];
        let bytes = 0;
        for (let n = after + 1; n <= clinic.last && bytes < PAGE_BYTES; n++) {
            const entry = await this.store.entry(clinic.id, n);
            entries.push(entry);
            bytes += entry.length;
        }
        return entries;
    }

    /** Called with each new entry, until the returned function is. */
    listen(clinic: Clinic, listener: Listener): () => void {
        clinic.listeners.add(listener);
        return () => clinic.listeners.delete(listener);
    }

    /** Resolves when the device has the turn. `left` fires if it stops waiting. */
    turn(clinic: Clinic, device: string, left: AbortSignal): Promise<void> {
        return new Promise((go) => {
            const waiter = { device, go: () => go() };
            clinic.waiting.push(waiter);
            left.addEventListener('abort', () => {
                const at = clinic.waiting.indexOf(waiter);
                if (at >= 0) clinic.waiting.splice(at, 1);
                go();
            }, { once: true });
            this.nextTurn(clinic);
        });
    }

    async addSnapshot(clinic: Clinic, envelope: Uint8Array, device: string) {
        const header = await this.check(clinic, envelope, 'snapshot', device);
        if (header.n > clinic.last) throw new Refused('The snapshot is ahead of the journal', 409);
        const head = header.n ? await sha256Hex(await this.store.entry(clinic.id, header.n)) : NO_ENTRY;
        if (header.p !== head) throw new Refused('The snapshot is of a different history', 409);
        await this.store.addSnapshot(clinic.id, header.n, envelope);
    }

    latestSnapshot(clinic: Clinic) {
        return this.store.latestSnapshot(clinic.id);
    }

    private endTurn(clinic: Clinic) {
        if (!clinic.holder) return;
        clearTimeout(clinic.holder.timer);
        clinic.holder = null;
        setImmediate(() => this.nextTurn(clinic));
    }

    private nextTurn(clinic: Clinic) {
        if (clinic.holder) return;
        const next = clinic.waiting.shift();
        if (!next) return;
        const timer = setTimeout(() => this.endTurn(clinic), this.turnMs);
        timer.unref?.();
        clinic.holder = { device: next.device, timer };
        next.go();
    }
}
