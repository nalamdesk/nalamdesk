/**
 * Puts each clinic's sealed saves in one order. It holds no clinic key: it
 * reads only an envelope's header, and checks that an approved device signed it
 * and that it follows the entry before.
 *
 * A save that two whole copies of the records cover is cleared away after a
 * while. Its step in the history stays, so that a device can still check a
 * history that runs past it, and so do the saves that change the devices.
 */
import { createHmac } from 'node:crypto';
import { concatBytes, SealedError, sha256, sha256Hex } from '../../shared/sealed/bytes';
import { CallHeader, readCallHeader, verifyCall } from '../../shared/sealed/calls';
import { changeDevices, Devices, epochOf } from '../../shared/sealed/devices';
import { type ListedFile, versionOf } from '../../shared/sealed/files';
import { EnvelopeHeader, EnvelopeKind, NO_ENTRY, readHeader, Roster, verifySignature } from '../../shared/sealed/envelope';
import { blocksIn, unpackNames } from '../../shared/sealed/parts';
import { link, packStep, Position, Step, STEP_BYTES, stepOf, unpackSteps } from '../../shared/sealed/history';
import { isRecoveryDevice, LOCATOR_PATTERN, RECOVERY_CODES } from '../../shared/sealed/recovery';
import { importRoster } from '../../shared/sealed/ticket';
import { Calls } from './calls';
import { Refused } from './refused';
import { JournalStore } from './store';

export { Refused };

/** How long a device that lost a race has the next number to itself. */
export const TURN_MS = 5000;
/** A reply carries at least one entry, and no more once past this. */
const PAGE_BYTES = 8 * 1024 * 1024;
/** And at most this many entries' steps in the history. */
const CHAIN_PAGE = 100_000;
/**
 * What one clinic's saves may take on disk unless told otherwise. Its
 * snapshots are bounded apart from this, so that a full clinic can still be
 * handed a fresh one after a device is removed.
 */
export const CLINIC_BYTES = 1024 * 1024 * 1024;

/** What the parts of its snapshots may take. */
export const PARTS_BYTES = 1024 * 1024 * 1024;

/** What its files may take, apart from its saves, and how many there may be. */
export const FILES_BYTES = 512 * 1024 * 1024;
const MAX_FILES = 5000;

/** When saves covered by two whole copies of the records are cleared away. */
export const CLEARING = {
    /** This many of the newest stay, whatever the copies cover. */
    keepNewest: 1000,
    /** And every save younger than this. */
    minAgeMs: 7 * 24 * 60 * 60 * 1000,
    /** Cleared for one new copy at most, which the device that sent it waits for. */
    atOnce: 1000
};
const REMOVED_AT_ONCE = 16;
const CLEARED = 'Those saves were cleared away. Open a newer copy of the records.';

export interface Listener {
    device: string;
    send(envelope: Uint8Array): void;
    /** The device was removed. */
    drop(): void;
}

/** What a new clinic is made of. */
export interface SignUp {
    invite: string;
    clinic: string;
    devices: Record<string, Uint8Array>;
    /** The records as they are at the start, sealed and signed by one of the devices. */
    snapshot: Uint8Array;
    /** One sealed recovery for each recovery device on the list. */
    recoveries: Array<{ device: string; locator: string; sealed: Uint8Array }>;
}

interface Waiter {
    device: string;
    go: () => void;
}

interface Clinic {
    id: string;
    devices: Devices;
    /** The current devices' keys, ready to verify with. */
    roster: Roster;
    /** Each entry's step in the history; entry n is at n - 1. */
    steps: Uint8Array[];
    /** Entries up to this one may be gone, but for those that change the devices. */
    cleared: number;
    /** The head after each number of entries, from none. */
    heads: string[];
    /** Which clinic key was in use after each number of entries, from none. */
    epochs: number[];
    /** What the entries take on disk. */
    bytes: number;
    /** Writes run one at a time. */
    tail: Promise<unknown>;
    /** And so do changes to its files. */
    fileTail: Promise<unknown>;
    /** And to the parts of its snapshots. */
    partTail: Promise<unknown>;
    /** What those parts take on disk, once counted. */
    partBytes: number | null;
    listeners: Set<Listener>;
    waiting: Waiter[];
    holder: { device: string; timer: NodeJS.Timeout } | null;
    calls: Calls;
}

const sameDevices = (a: Record<string, Uint8Array>, b: Record<string, Uint8Array>) =>
    Object.keys(a).length === Object.keys(b).length &&
    Object.entries(a).every(([id, key]) => Object.prototype.hasOwnProperty.call(b, id) && Buffer.from(key).equals(b[id]));

const isListOf = async (header: EnvelopeHeader, list: Uint8Array) =>
    await sha256Hex(list) === header.parts && unpackNames(list).length === blocksIn(header.size!);

export class Journal {
    private readonly clinics = new Map<string, Promise<Clinic | null>>();
    private halfKey: Promise<Buffer> | null = null;

    constructor(private readonly store: JournalStore, private readonly turnMs = TURN_MS, private readonly callWaitMs?: number,
        private readonly clinicBytes = CLINIC_BYTES, private readonly filesBytes = FILES_BYTES, private readonly partsBytes = PARTS_BYTES,
        private readonly clearing = CLEARING) { }

    /** Whether the folder the journal lives in can be written. */
    healthy(): Promise<boolean> {
        return this.store.writable();
    }

    /**
     * Creates a clinic for the holder of an invitation. Sent again after a lost
     * reply, it succeeds again.
     */
    async signUp({ invite, clinic, devices, snapshot, recoveries }: SignUp): Promise<void> {
        let header;
        let roster: Roster;
        try {
            header = readHeader(snapshot);
            roster = await importRoster(devices);
        } catch {
            throw new Refused('Not a clinic sign-up', 400);
        }
        if (header.k !== 'snapshot' || header.c !== clinic || header.n !== 0 || header.p !== NO_ENTRY || header.e !== 0 ||
            !Object.prototype.hasOwnProperty.call(roster, header.d) || !await verifySignature(snapshot, roster[header.d])) {
            throw new Refused('The first copy of the records does not match the clinic', 400);
        }
        const holders = Object.keys(devices).filter(isRecoveryDevice);
        if (!holders.length || holders.length > RECOVERY_CODES || holders.length !== recoveries.length ||
            !holders.every((holder) => recoveries.some((one) => one.device === holder)) ||
            new Set(recoveries.map((one) => one.locator)).size !== recoveries.length) {
            throw new Refused('Each recovery code of a clinic has its own device', 400);
        }
        // Checked before the invitation is spent on them.
        const existing = await this.store.devices(clinic);
        if (existing && !sameDevices(existing, devices)) throw new Refused('That clinic id is taken', 409);
        if (!await this.store.claimInvite(invite, clinic)) throw new Refused('That invitation has been used', 403);
        // Sent again, each recovery is already noted for the same device.
        const kept: string[] = [];
        for (const { device, locator, sealed } of recoveries) {
            if (!await this.store.keepRecovery(clinic, device, locator, sealed)) {
                // A sign-up that did not happen leaves no recovery behind. Those
                // of a clinic that already exists are its own, and stay.
                if (!existing) for (const one of kept) await this.store.dropRecovery(clinic, one);
                throw new Refused('Make a new recovery code', 409);
            }
            kept.push(device);
        }
        // The clinic exists once its devices are on disk, so they go last.
        await this.store.addClinic(clinic, devices, snapshot);
    }

    /**
     * The service's half of the key to what a device keeps (`sealed/device/split.ts`).
     * Worked out, not kept, so an older copy of the journal cannot lose one, and
     * different for each clinic and device's keys, so it is of use to that device
     * alone, and only under the clinic that can remove it.
     */
    async half(clinic: string, device: string, publicKeys: Uint8Array): Promise<Uint8Array> {
        const key = await this.secret();
        return createHmac('sha256', key).update(`device half v1|${clinic}|${device}|`).update(publicKeys).digest();
    }

    /** The secret the halves come from. A failed read is tried again the next time. */
    secret(): Promise<Buffer> {
        return this.halfKey ??= this.store.halfKey().catch((error) => {
            this.halfKey = null;
            throw error;
        });
    }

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
        const cleared = unpackSteps(await this.store.clearedSteps(id, STEP_BYTES));
        const last = await this.store.lastEntry(id, cleared.length);
        const clinic: Clinic = {
            id, devices: { current: devices, former: {} }, roster: await importRoster(devices), steps: [], heads: [NO_ENTRY], epochs: [0], bytes: 0,
            cleared: cleared.length,
            tail: Promise.resolve(), fileTail: Promise.resolve(), partTail: Promise.resolve(), partBytes: null, listeners: new Set(), waiting: [], holder: null, calls: new Calls(this.callWaitMs)
        };
        for (const [i, step] of cleared.entries()) {
            if (step.changesDevices) await this.extend(clinic, await this.store.entry(id, i + 1));
            else await this.extendStep(clinic, step);
        }
        // Still on disk if a clearing was cut short.
        for (const n of await this.store.entryNumbers(id)) {
            if (n > cleared.length || cleared[n - 1].changesDevices) continue;
            clinic.bytes += (await this.store.entryStat(id, n))?.bytes ?? 0;
        }
        for (let n = cleared.length + 1; n <= last; n++) await this.extend(clinic, await this.store.entry(id, n));
        // In case the service stopped between a removal and this, or a copy brought one back.
        for (const device of Object.keys(clinic.devices.former).filter(isRecoveryDevice)) {
            await this.store.dropRecovery(id, device);
        }
        return clinic;
    }

    private async extend(clinic: Clinic, envelope: Uint8Array) {
        const { r, d } = readHeader(envelope);
        if (r) {
            clinic.devices = changeDevices(clinic.devices, r, d);
            clinic.roster = await importRoster(clinic.devices.current);
        }
        await this.extendStep(clinic, await stepOf(envelope));
        clinic.bytes += envelope.length;
    }

    private async extendStep(clinic: Clinic, step: Step) {
        const before: Position = { n: clinic.steps.length, head: clinic.heads[clinic.steps.length] };
        const after = await link(before, step);
        clinic.heads.push(after.head);
        clinic.epochs.push(epochOf(clinic.devices));
        clinic.steps.push(packStep(step));
    }

    /** Cuts off a device that may no longer save. */
    private cutOff(clinic: Clinic) {
        const gone = (device: string) => !Object.prototype.hasOwnProperty.call(clinic.devices.current, device);
        for (const listener of clinic.listeners) {
            if (!gone(listener.device)) continue;
            clinic.listeners.delete(listener); // before the change itself is sent out
            listener.drop();
        }
        for (const waiter of clinic.waiting.filter((w) => gone(w.device))) {
            clinic.waiting.splice(clinic.waiting.indexOf(waiter), 1);
            waiter.go();
        }
        for (const device of Object.keys(clinic.devices.former)) clinic.calls.drop(device);
    }

    /** A call must be signed by the device that sends it, and be addressed as the request is. */
    async checkCall(clinic: Clinic, envelope: Uint8Array, from: string, to: string): Promise<CallHeader> {
        let header;
        try {
            header = readCallHeader(envelope);
        } catch {
            throw new Refused('Not a sealed call', 400);
        }
        if (header.c !== clinic.id || header.from !== from || header.to !== to) throw new Refused('The header does not match the request', 400);
        // It may have been removed while the call was arriving.
        if (!Object.prototype.hasOwnProperty.call(clinic.roster, from)) throw new Refused('This device was removed from the organisation', 403);
        if (!await verifyCall(envelope, clinic.roster[from])) throw new Refused('The signature does not match', 400);
        return header;
    }

    /** Checks a call and hands it on; resolves with the reply. `left` fires if the caller stops waiting. */
    async placeCall(clinic: Clinic, envelope: Uint8Array, from: string, to: string, left: AbortSignal): Promise<Uint8Array> {
        const header = await this.checkCall(clinic, envelope, from, to);
        // Asked again with nothing awaited before the call waits, so that a
        // removal either is seen here or ends the waiting call.
        if (!Object.prototype.hasOwnProperty.call(clinic.devices.current, from)) throw new Refused('This device was removed from the organisation', 403);
        return clinic.calls.place(header, envelope, left);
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
        return this.inLine(clinic, async () => {
            // A retry of an entry whose reply was lost.
            if (header.n <= clinic.steps.length) return this.held(clinic, header.n, envelope);
            if (clinic.holder && clinic.holder.device !== device) return 'taken';
            const outcome = await this.take(clinic, header, envelope);
            if (outcome === 'stored') this.endTurn(clinic);
            return outcome;
        });
    }

    /**
     * Takes an entry again, from any approved device, after the journal was
     * restored from an older copy. Its author's signature and its place in the
     * chain are checked as they were the first time. It waits for no turn:
     * what was saved before comes ahead of a save still being made.
     */
    giveBack(clinic: Clinic, envelope: Uint8Array): Promise<'stored' | 'taken'> {
        return this.inLine(clinic, async () => {
            let claimed: EnvelopeHeader;
            try {
                claimed = readHeader(envelope);
            } catch {
                throw new Refused('Not a sealed envelope', 400);
            }
            // Already here, the same to the byte: its author may be gone since.
            if (claimed.n >= 1 && claimed.n <= clinic.steps.length) return this.held(clinic, claimed.n, envelope);
            // Read in line: the entry before this one may have changed the devices.
            if (!Object.prototype.hasOwnProperty.call(clinic.roster, claimed.d)) return 'taken';
            return this.take(clinic, await this.check(clinic, envelope, 'entry', claimed.d), envelope);
        });
    }

    private inLine<T>(clinic: Clinic, work: () => Promise<T>): Promise<T> {
        const result = clinic.tail.then(work);
        clinic.tail = result.catch(() => undefined);
        return result;
    }

    /** Told by the history's step, which outlives the entry. */
    private async held(clinic: Clinic, n: number, envelope: Uint8Array): Promise<'stored' | 'taken'> {
        return Buffer.from(clinic.steps[n - 1].subarray(1)).equals(await sha256(envelope)) ? 'stored' : 'taken';
    }

    /** Stores a signed entry if it is the next one. To be run in line. */
    private async take(clinic: Clinic, header: EnvelopeHeader, envelope: Uint8Array): Promise<'stored' | 'taken'> {
        const last = clinic.steps.length;
        if (header.n !== last + 1 || header.p !== clinic.heads[last]) return 'taken';
        if (header.e !== clinic.epochs[last]) throw new Refused('That is not the organisation key now in use', 400);
        await this.assertAllowed(clinic, header);
        if (clinic.bytes + envelope.length > this.clinicBytes) {
            throw new Refused('This organisation has used all its space on the service. Contact support.', 507);
        }
        if (!await this.store.addEntry(clinic.id, header.n, envelope)) {
            await this.adopt(clinic);
            return 'taken';
        }
        await this.follow(clinic, header, envelope);
        return 'stored';
    }

    /**
     * Takes up entries that the store holds and this journal does not: ones
     * that reached the copy in S3 without an answer coming back, or that
     * another copy of the service stored.
     */
    private async adopt(clinic: Clinic) {
        for (;;) {
            const envelope = await this.store.entryIfThere(clinic.id, clinic.steps.length + 1);
            if (!envelope) return;
            await this.follow(clinic, readHeader(envelope), envelope);
        }
    }

    /** Moves on by an entry now stored, and tells the devices. */
    private async follow(clinic: Clinic, header: EnvelopeHeader, envelope: Uint8Array) {
        await this.extend(clinic, envelope);
        if (header.r) this.cutOff(clinic);
        if (header.r && 'remove' in header.r && isRecoveryDevice(header.r.remove)) {
            // The entry is stored either way; loading the clinic tries again.
            await this.store.dropRecovery(clinic.id, header.r.remove)
                .catch((error) => console.error('[journal] a replaced recovery was not dropped', error));
        }
        for (const listener of clinic.listeners) listener.send(envelope);
    }

    /** Checked in turn with the writes: the sender may have just been removed. */
    private async assertAllowed(clinic: Clinic, header: EnvelopeHeader) {
        if (!Object.prototype.hasOwnProperty.call(clinic.devices.current, header.d)) {
            throw new Refused('This device was removed from the organisation', 403);
        }
        if (!header.r) return;
        try {
            // A key that cannot be loaded would leave a journal that cannot either.
            await importRoster(changeDevices(clinic.devices, header.r, header.d).current);
        } catch (error) {
            throw new Refused(error instanceof SealedError ? error.message : 'That is not a device key', 400);
        }
    }

    /**
     * The entries after `after`, oldest first; fewer than all when they are
     * large, or when one further on was cleared away. Refused when the first
     * of them was.
     */
    async entriesAfter(clinic: Clinic, after: number, limit = Infinity): Promise<Uint8Array[]> {
        const entries: Uint8Array[] = [];
        let bytes = 0;
        for (let n = after + 1; n <= clinic.steps.length && bytes < PAGE_BYTES && entries.length < limit; n++) {
            const entry = n <= clinic.cleared ? await this.store.entryIfThere(clinic.id, n) : await this.store.entry(clinic.id, n);
            if (!entry) {
                if (!entries.length) throw new Refused(CLEARED, 410);
                break;
            }
            entries.push(entry);
            bytes += entry.length;
        }
        return entries;
    }

    /** As `entriesAfter`, but none where they were cleared away: the device asks again and is told. */
    async entriesMissed(clinic: Clinic, after: number): Promise<Uint8Array[]> {
        return this.entriesAfter(clinic, after).catch((error) => {
            if (error instanceof Refused && error.status === 410) return [];
            throw error;
        });
    }

    /** The history's steps after entry `after`, 33 bytes each. */
    chainAfter(clinic: Clinic, after: number): Uint8Array {
        return concatBytes(clinic.steps.slice(after, after + CHAIN_PAGE));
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

    /** `list` names the parts of a copy sent in parts, which must all be here. */
    async addSnapshot(clinic: Clinic, envelope: Uint8Array, device: string, list?: Uint8Array) {
        const header = await this.check(clinic, envelope, 'snapshot', device);
        if (header.n > clinic.steps.length) throw new Refused('The snapshot is ahead of the journal', 409);
        if (header.p !== clinic.heads[header.n]) throw new Refused('The snapshot is of a different history', 409);
        if (header.e !== clinic.epochs[header.n]) throw new Refused('That is not the organisation key then in use', 400);
        if (!!list !== !!header.parts || (list && !await isListOf(header, list))) throw new Refused('Not the list of its parts', 400);
        await this.changeParts(clinic, device, async () => {
            if (list && (await this.store.missingParts(clinic.id, unpackNames(list))).length) throw new Refused('Some of its parts are missing', 409);
            await this.store.addSnapshot(clinic.id, header.n, envelope, list);
            clinic.partBytes = await this.store.tidyParts(clinic.id);
            // The copy is kept whether or not this goes through; the next one tries again.
            await this.clearOld(clinic).catch((error) => console.error('[journal] old saves were not cleared', error));
        });
    }

    /** Clears away saves that both copies kept cover, if they are old and not among the newest. */
    private async clearOld(clinic: Clinic) {
        const covered: number[] = [];
        for await (const { envelope, list } of this.store.snapshots(clinic.id)) {
            const header = readHeader(envelope);
            if (header.parts && (!list || !await isListOf(header, list) ||
                (await this.store.missingParts(clinic.id, unpackNames(list))).length)) return;
            covered.push(header.n);
        }
        if (covered.length < 2) return;
        const { keepNewest, minAgeMs, atOnce } = this.clearing;
        const upTo = Math.min(...covered, clinic.steps.length - keepNewest, clinic.cleared + atOnce);
        let to = clinic.cleared;
        while (to < upTo) {
            const entry = await this.store.entryStat(clinic.id, to + 1);
            if (!entry || Date.now() - entry.writtenAt < minAgeMs) break;
            to++;
        }
        if (to > clinic.cleared) {
            // Their steps are filed before any of them goes.
            await this.store.addClearedSteps(clinic.id, to, concatBytes(clinic.steps.slice(clinic.cleared, to)));
            clinic.cleared = to;
        }
        // Also what an earlier try left behind.
        const gone = (await this.store.entryNumbers(clinic.id)).filter((n) => n <= clinic.cleared && clinic.steps[n - 1][0] === 0);
        for (let at = 0; at < gone.length; at += REMOVED_AT_ONCE) {
            await Promise.all(gone.slice(at, at + REMOVED_AT_ONCE).map(async (n) => {
                const entry = await this.store.entryStat(clinic.id, n);
                await this.store.removeEntry(clinic.id, n);
                clinic.bytes -= entry?.bytes ?? 0;
            }));
        }
    }

    /** The newest copy that is whole: one restored from a backup may lack parts. */
    async latestSnapshot(clinic: Clinic, partsToo: boolean): Promise<{ envelope: Uint8Array; list?: Uint8Array } | null> {
        for await (const { envelope, list } of this.store.snapshots(clinic.id)) {
            const header = readHeader(envelope);
            if (!header.parts) return { envelope };
            if (!partsToo || !list || !await isListOf(header, list)) continue;
            if (!(await this.store.missingParts(clinic.id, unpackNames(list))).length) return { envelope, list };
        }
        return null;
    }

    part(clinic: Clinic, name: string): Promise<Uint8Array | null> {
        return this.store.part(clinic.id, name);
    }

    missingParts(clinic: Clinic, names: string[], device: string): Promise<string[]> {
        return this.changeParts(clinic, device, () => this.store.missingParts(clinic.id, names));
    }

    addPart(clinic: Clinic, name: string, contents: Uint8Array, device: string): Promise<void> {
        return this.changeParts(clinic, device, async () => {
            clinic.partBytes ??= await this.store.tidyParts(clinic.id);
            if (clinic.partBytes + contents.length > this.partsBytes) {
                throw new Refused('This organisation has no space left for copies of its records on the service.', 507);
            }
            if (await this.store.addPart(clinic.id, name, contents)) clinic.partBytes += contents.length;
        });
    }

    file(clinic: Clinic, name: string): Promise<Uint8Array | null> {
        return this.store.file(clinic.id, name);
    }

    /** Writes a file if its contents are still those of `version`. `'changed'` means another device was first. */
    putFile(clinic: Clinic, name: string, contents: Uint8Array, version: string, device: string): Promise<'stored' | 'changed'> {
        return this.changeFiles(clinic, device, async () => {
            if (await versionOf(await this.store.file(clinic.id, name)) !== version) return 'changed';
            const others = (await this.store.files(clinic.id)).filter((file) => file.name !== name);
            if (others.length >= MAX_FILES || others.reduce((sum, file) => sum + file.bytes, contents.length) > this.filesBytes) {
                throw new Refused('This organisation has no space left for files on the service.', 507);
            }
            await this.store.replaceFile(clinic.id, name, contents);
            return 'stored';
        });
    }

    removeFile(clinic: Clinic, name: string, device: string): Promise<void> {
        return this.changeFiles(clinic, device, () => this.store.removeFile(clinic.id, name));
    }

    listFiles(clinic: Clinic, device: string): Promise<ListedFile[]> {
        // In turn, since it clears half-written files.
        return this.changeFiles(clinic, device, async () => (await this.store.files(clinic.id))
            .map(({ name, writtenAt }) => ({ name, ageMs: Math.max(0, Date.now() - writtenAt) })));
    }

    private changeFiles<T>(clinic: Clinic, device: string, work: () => Promise<T>): Promise<T> {
        return this.inTurn(clinic, 'fileTail', device, work);
    }

    private changeParts<T>(clinic: Clinic, device: string, work: () => Promise<T>): Promise<T> {
        return this.inTurn(clinic, 'partTail', device, work);
    }

    /** One change at a time, apart from the saves, which do not wait for a large file. */
    private inTurn<T>(clinic: Clinic, tail: 'fileTail' | 'partTail', device: string, work: () => Promise<T>): Promise<T> {
        const result = clinic[tail].then(() => {
            // It may have been removed while the file was arriving.
            if (!Object.prototype.hasOwnProperty.call(clinic.devices.current, device)) {
                throw new Refused('This device was removed from the organisation', 403);
            }
            return work();
        });
        clinic[tail] = result.catch(() => undefined);
        return result;
    }

    organisationOf(clinic: Clinic) {
        return this.store.organisationOf(clinic.id);
    }

    /** The clinic with that Organisation ID, or null. */
    async clinicWith(organisation: string): Promise<Clinic | null> {
        const id = await this.store.clinicWith(organisation);
        return id ? this.clinic(id) : null;
    }

    hasInvite(invite: string) {
        return this.store.hasInvite(invite);
    }

    /** The sealed recovery of a new recovery device, sent by a device of the clinic. */
    async addRecovery(clinic: Clinic, holder: string, locator: string, sealed: Uint8Array): Promise<void> {
        if (!LOCATOR_PATTERN.test(locator)) throw new Refused('Not a recovery', 400);
        // In turn with the writes, so that the device is not removed meanwhile.
        const work = clinic.tail.then(async () => {
            if (!isRecoveryDevice(holder) || !Object.prototype.hasOwnProperty.call(clinic.devices.current, holder)) {
                throw new Refused('That is not a recovery device of this organisation', 400);
            }
            if (!await this.store.keepRecovery(clinic.id, holder, locator, sealed)) {
                throw new Refused('Make a new recovery code', 409);
            }
        });
        clinic.tail = work.catch(() => undefined);
        return work;
    }

    /** A clinic's sealed recovery, or null. */
    async recovery(locator: string): Promise<Buffer | null> {
        return LOCATOR_PATTERN.test(locator) ? this.store.recovery(locator) : null;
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
