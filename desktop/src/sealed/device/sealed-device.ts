/**
 * One approved staff device: the records code on the device's own copy of the
 * database. A save runs here first and counts only once the journal holds it
 * under the next number. A save that loses that number is taken back and run
 * again on top of what came first, so numbers such as tokens and bills stay
 * unique.
 */
import { OUTDATED, UPDATE_NEEDS_SERVICE } from '../../shared/sealed/connector';
import { DatabaseService } from '../../main/services/DatabaseService';
import { auditContext } from '../../main/services/AuditContext';
import { invokeDbMethod } from '../../shared/ipc-db-args';
import type { RequestContext } from '../../shared/request-context';
import { compress, concatBytes, decompress, fromBase64Url, SealedError, sha256, sha256Hex, toBase64Url } from '../../shared/sealed/bytes';
import { changeDevices, Devices, epochOf } from '../../shared/sealed/devices';
import { CLINIC_KEY_BYTES, fileKey, keyHeld, unwrapKey, wrapKey } from '../../shared/sealed/keys';
import { isRecoveryDevice } from '../../shared/sealed/recovery';
import { importClinicKey, importRoster } from '../../shared/sealed/ticket';
import { readHeader, seal, unseal, DeviceChange, Roster, verifySignature } from '../../shared/sealed/envelope';
import { assertAgrees, assertReaches, checkCode, follow, Position, link } from '../../shared/sealed/history';
import { applyChanges, packChanges } from '../../shared/sealed/pages';
import { FrameReader } from '../../shared/sealed/wire';
import { BrowserDatabase } from '../engine/database';
import { Ids, USED_UP } from '../offline/ids';
import { join, Refusal } from '../offline/join';
import { Change, openWaiting, sealWaiting, Waiting } from '../offline/waiting';
import type { Sqlite3 } from '../engine/load-sqlite';
import type { PageChanges } from '../engine/page-file';
import { CALLS_AT_ONCE } from '../../shared/sealed/calls';
import { AnswerOptions, answerCalls, askDevice, atOnce, CallContext, CallHandler } from './calls';
import { JournalClient, JournalError, Unreachable } from './journal-client';
import type { Anchor, DeviceStore } from './local-store';

/** The device that stores an entry whose number divides by this publishes a snapshot. */
const SNAPSHOT_EVERY = 500;
/** A returning device this far behind a snapshot opens it instead of running every save since. */
const JUMP_AFTER = 1000;
/** More kept entries than this and the device folds them into its own snapshot. */
const KEPT_ENTRIES = 200;
const ATTEMPTS = 20;
/** How often a device with saves of its own tries to join them. */
const REJOIN_MS = 15_000;
/** How many of the latest entries' hashes a device remembers, to spot its own unanswered ones. */
const SEEN_KEPT = 2000;
/** How long a call waits for this device to catch up with the other end. */
const REACH_MS = 10_000;
/** The journal sends something at least every 25 seconds. */
const QUIET_MS = 60_000;

export interface SealedDeviceOptions {
    sqlite3: Sqlite3;
    journal: JournalClient;
    store: DeviceStore;
    clinic: string;
    /** The clinic's keys from the join code, oldest first. */
    keys: Uint8Array[];
    device: string;
    signingKey: CryptoKey;
    /** X25519, for receiving a new clinic key. */
    boxKey: CryptoKey;
    /** The devices approved when the join code was made, and those removed by then. */
    devices: Record<string, Uint8Array>;
    former?: Record<string, Uint8Array>;
    /** How far the history had got, from the join code. */
    seen: Position;
    /** Another device's save has been applied. */
    onChange?: () => void;
    /** The journal offered something this device will not accept. */
    onAlarm?: (message: string) => void;
    cacheMb?: number;
    snapshotEvery?: number;
    jumpAfter?: number;
    /** The device has been cut off, has more waiting, or has joined it all. */
    onApart?: (apart: { cutOff: boolean; saves: number }) => void;
    /** Go on saving while the service cannot be reached, and join the saves later. */
    offline?: boolean;
    rejoinEvery?: number;
}

/** What a save is, for a device that may have to keep it for later. */
export interface SaveAs {
    /** Whether it may be made without the service. */
    apart?: boolean;
    userId?: number;
    method?: string;
    args?: unknown[];
}

export interface OpenReport {
    /** True when the journal could not be reached and only this device's copy was used. */
    offline: boolean;
    /** Milliseconds spent on each step. */
    timings: Record<string, number>;
    databaseBytes: number;
}

const NOT_CONFIRMED = 'The save could not be confirmed. Check whether it is there before entering it again.';

const NEEDS_SERVICE = 'This needs the internet. Try again once the connection is back.';
const NOT_SENT = 'NOT SAVED: no connection to the service. Nothing was changed.';

/** A save that was sent and never answered: it may be in the history. */
class Unconfirmed extends Error {
    constructor(readonly envelope: Uint8Array) {
        super(NOT_CONFIRMED);
    }
}

const REMOVED = 'This device was removed from the organisation';
/** Said when the records are ahead of this page's code, which reloading replaces. */
export { OUTDATED, UPDATE_NEEDS_SERVICE };

const schemaOf = (db: BrowserDatabase) => Number(db.pragma('user_version', { simple: true }) || 0);

/** Code that is older than the records must not touch them. */
function assertUnderstood(db: BrowserDatabase) {
    if (schemaOf(db) > DatabaseService.latestSchemaVersion()) throw new SealedError(OUTDATED);
}
/** The journal's own word that this device may no longer take part. */
/** A new clinic key, and a copy of it for each device that stays. */
interface NewKey {
    raw: Uint8Array;
    wraps: Record<string, Uint8Array>;
}

/** The body of a change of devices. */
const encodeKeys = (wraps: Record<string, Uint8Array> = {}) => new TextEncoder().encode(JSON.stringify({
    keys: Object.fromEntries(Object.entries(wraps).map(([id, wrapped]) => [id, toBase64Url(wrapped)]))
}));

const isRemoval = (error: unknown) => error instanceof JournalError && error.status === 403;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class SealedDevice {
    private readonly records = new DatabaseService();
    private db: BrowserDatabase | null = null;
    private position: Position = { n: 0, head: '' };
    private known: Anchor;
    private readonly imported = new WeakMap<Uint8Array, Promise<CryptoKey>>();
    /** The clinic's keys by epoch. */
    private readonly keys: Uint8Array[];
    private readonly ciphers = new WeakMap<Uint8Array, Promise<CryptoKey>>();
    /** Everything that touches the database runs one at a time. */
    private tail: Promise<unknown> = Promise.resolve();
    private alarm: string | null = null;
    private live: AbortController | null = null;
    private answering: AbortController | null = null;
    private closed = false;

    /** Ids for a device that may save apart, on the database now open. */
    private ids: Ids | null = null;
    /** True from the moment the service stops answering until what was saved since is joined. */
    private cutOff = false;
    private waiting: Waiting[] = [];
    /** The pages the waiting saves changed here, to take out before applying others'. */
    private applied: PageChanges[] = [];
    private readonly seenEntries = new Set<string>();
    private retry: ReturnType<typeof setTimeout> | null = null;

    constructor(private readonly options: SealedDeviceOptions) {
        this.known = { ...options.seen, current: options.devices, former: options.former ?? {}, wraps: {} };
        this.keys = [...options.keys];
    }

    get id(): string { return this.options.device; }

    /** How many devices have been removed; the clinic key in use was made at the last removal. */
    get epoch(): number { return epochOf(this.known); }

    private get mayPart(): boolean { return !!this.options.offline && !!this.options.store.putWaiting; }

    /** How many saves are only on this device, and whether it is cut off from the service. */
    get apart(): { cutOff: boolean; saves: number } {
        return { cutOff: this.cutOff, saves: this.waiting.filter((one) => !one.quiet).length };
    }

    private tellApart() {
        this.options.onApart?.(this.apart);
    }

    /** The number and hash of the last save this device holds. */
    get at(): Position { return { ...this.position }; }

    /**
     * What to show for comparing with another device. A lower number than the
     * other's means this one has not caught up, or is being held back.
     */
    async checkCode(): Promise<{ n: number; code: string }> {
        const at = this.at;
        return { n: at.n, code: await checkCode(this.options.clinic, at) };
    }

    /** The clinic's devices, as far as the history this device knows goes. */
    get devices(): Devices { return { current: { ...this.known.current }, former: { ...this.known.former } }; }

    private cipher(epoch: number): Promise<CryptoKey> {
        const raw = this.keys[epoch];
        if (!raw) throw new SealedError(`This device does not have the organisation key number ${epoch + 1}`);
        let key = this.ciphers.get(raw);
        if (!key) this.ciphers.set(raw, key = importClinicKey(raw));
        return key;
    }

    /** Takes this device's copy of the key that a removal brought in. */
    private async receiveKey(body: Uint8Array, devices: Devices): Promise<{ epoch: number; wrapped: Uint8Array }> {
        const { device, boxKey, clinic } = this.options;
        const epoch = epochOf(devices);
        let wrapped: Uint8Array;
        try {
            wrapped = fromBase64Url(JSON.parse(new TextDecoder().decode(body)).keys[device]);
        } catch {
            throw new SealedError('The change of devices brought no new organisation key for this one');
        }
        this.keys[epoch] = await unwrapKey(wrapped, boxKey, devices.current[device], { clinic, epoch });
        return { epoch, wrapped };
    }

    private get database(): BrowserDatabase {
        if (this.alarm) throw new SealedError(this.alarm);
        if (!this.db || this.closed) throw new Error('The records are not open');
        return this.db;
    }

    open(): Promise<OpenReport> {
        return this.exclusively(async () => {
            const timings: Record<string, number> = {};
            let at = performance.now();
            const lap = (step: string) => {
                const now = performance.now();
                timings[step] = Math.round(now - at);
                at = now;
            };
            try {
                const stored = await this.options.store.load();
                if (stored.known) {
                    assertAgrees(stored.known, this.known);
                    if (stored.known.n > this.known.n) this.known = stored.known;
                    // Keys that arrived after the join code was made.
                    for (const [epoch, wrapped] of Object.entries(stored.known.wraps)) {
                        this.keys[Number(epoch)] ??= await unwrapKey(wrapped, this.options.boxKey,
                            this.known.current[this.options.device], { clinic: this.options.clinic, epoch: Number(epoch) });
                    }
                }
                lap('readLocal');
                let envelope = stored.snapshot;
                if (!envelope) {
                    envelope = await this.options.journal.snapshot();
                    if (!envelope) throw new Error('This organisation has no records to open yet');
                    lap('download');
                }
                await this.attach(envelope, stored.snapshot ? 'local' : 'journal');
                lap('open');
                if (!stored.snapshot) await this.options.store.putSnapshot(envelope, this.known);
                for (const entry of stored.entries) {
                    if (readHeader(entry).n === this.position.n + 1) await this.apply(entry, false);
                }
                if (this.mayPart) this.waiting = stored.waiting ?? [];
                lap('replay');
                let offline = false;
                try {
                    if (stored.snapshot) await this.jumpAhead();
                    await this.catchUp();
                    await this.assertJournalHoldsOurs();
                } catch (error) {
                    if (!(error instanceof Unreachable)) throw error;
                    offline = true;
                }
                assertReaches(this.position, this.known);
                lap('catchUp');
                if (schemaOf(this.database) < DatabaseService.latestSchemaVersion()) {
                    if (offline) throw new Error(UPDATE_NEEDS_SERVICE);
                    await this.upgrade();
                    lap('upgrade');
                }
                const since = stored.snapshot ? readHeader(stored.snapshot).n : 0;
                if (stored.entries.filter((entry) => readHeader(entry).n > since).length > KEPT_ENTRIES) await this.keepSnapshot();
                // Only now, so that what is kept holds nothing of the waiting saves.
                if (this.mayPart) {
                    this.cutOff = offline || this.waiting.length > 0;
                    await this.layOn();
                    if (!offline) {
                        if (this.cutOff) await this.rejoinNow();
                        await this.replenish();
                    } else this.tryLater();
                    this.tellApart();
                }
                return { offline, timings, databaseBytes: this.db!.file.size };
            } catch (error) {
                this.db?.close();
                this.db = null;
                throw error;
            }
        });
    }

    /** Runs one of the records methods, as the screens do on a server. */
    call(method: string, args: unknown[], actor: RequestContext): Promise<unknown> {
        return this.run((records) => invokeDbMethod(records, method, args, actor));
    }

    /** Runs `work` on the records, and saves whatever it wrote. */
    run<T>(work: (records: DatabaseService) => T | Promise<T>, as: SaveAs = {}): Promise<T> {
        return this.exclusively(async () => {
            const value = await this.save(work, as);
            await this.replenish();
            return value;
        });
    }

    /**
     * Brings the records up to this page's code, as one save like any other.
     * Devices still on the old code stop when it reaches them.
     */
    private upgrade(): Promise<void> {
        return this.save(async (records) => {
            // Another device may have done it while this save waited its turn.
            const from = schemaOf(this.database);
            if (from >= DatabaseService.latestSchemaVersion()) return;
            await records.migrate({ skipBackup: true });
            // New tables need counting too.
            this.countIds();
            records.logAudit('RECORDS_UPGRADED', 'clinic', null, null, `From version ${from} to ${DatabaseService.latestSchemaVersion()}`);
        });
    }

    private async save<T>(work: (records: DatabaseService) => T | Promise<T>, as: SaveAs = {}): Promise<T> {
        if (this.cutOff) return this.saveApart(work, as);
        for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
            const db = this.database;
            db.record();
            let value: T | undefined;
            let failure: { error: unknown } | null = null;
            try {
                value = await this.numbered(false, () => auditContext.run({ deviceId: this.options.device }, () => work(this.records)));
            } catch (error) {
                failure = { error };
            }
            const changes = db.takeChanges();
            // A method that wrote and then threw keeps what it wrote, as on a server.
            try {
                if (changes && !await this.commit(changes)) continue;
            } catch (error) {
                const lost = error instanceof Unconfirmed || (error as Error).message === NOT_SENT;
                if (!lost || !this.canPart(as)) throw error;
                this.part();
                return this.saveApart(work, as, error instanceof Unconfirmed ? [await sha256Hex(error.envelope)] : []);
            }
            if (failure) throw failure.error;
            return value as T;
        }
        throw new Error('NOT SAVED: other devices kept saving first. Try again.');
    }

    private canPart(as: SaveAs): boolean {
        return this.mayPart && !!as.apart && !!this.ids?.number();
    }

    private part() {
        this.cutOff = true;
        this.tellApart();
        // A live stream that still looks open would not say when the service is back.
        this.live?.abort();
        this.tryLater();
    }

    /** Runs `work` with its new rows numbered so that no other device can give the same. */
    private numbered<T>(apart: boolean, work: () => T | Promise<T>): T | Promise<T> {
        const number = this.ids?.number();
        this.records.series = number ? { device: number, apart } : null;
        return this.ids ? this.ids.run(apart, work) : work();
    }

    /** A save the service is not there for: kept on this device, to be joined. */
    private async saveApart<T>(work: (records: DatabaseService) => T | Promise<T>, as: SaveAs, instead: string[] = []): Promise<T> {
        const db = this.database;
        const ids = this.ids;
        if (!ids?.number()) throw new Error(USED_UP);
        let failure: { error: unknown } | null = null;
        db.record();
        const { value, changeset } = await db.changedRows(async () => {
            try {
                return await this.numbered(true, () => auditContext.run({ deviceId: this.options.device }, () => work(this.records)));
            } catch (error) {
                failure = { error };
                return undefined;
            }
        });
        const pages = db.takeChanges();
        if (pages) {
            try {
                if (!as.apart) throw new Error(NEEDS_SERVICE);
                const epoch = epochOf(this.known);
                const change: Change = {
                    changeset, at: new Date().toISOString(), userId: as.userId ?? null,
                    method: as.method ?? null, details: as.args ? JSON.stringify(as.args) : null
                };
                const sealed = await sealWaiting(await this.cipher(epoch), epoch, change, instead);
                const waiting = [...this.waiting, { ...sealed, quiet: !as.method }];
                // On the device before the screen hears that it is saved.
                await this.options.store.putWaiting!(waiting);
                this.waiting = waiting;
                this.applied.push(pages);
                this.tellApart();
            } catch (error) {
                db.undo(pages);
                throw error;
            }
        }
        if (failure) throw (failure as { error: unknown }).error;
        return value as T;
    }

    /** Takes the waiting saves out, leaving the records as the history has them. */
    private lift() {
        for (const pages of this.applied.reverse()) this.database.undo(pages);
        this.applied = [];
    }

    /** Puts the waiting saves back on top of the history. */
    private async layOn() {
        for (const waiting of this.waiting) {
            const { changeset } = await openWaiting(await this.cipher(waiting.epoch), waiting);
            const db = this.database;
            db.record();
            join(db, changeset);
            const pages = db.takeChanges();
            if (pages) this.applied.push(pages);
        }
    }

    /** Tries to join the waiting saves. Does nothing on a device that is not cut off. */
    rejoin(): Promise<void> {
        return this.exclusively(async () => {
            if (!this.cutOff) return;
            await this.rejoinNow();
            await this.replenish();
        });
    }

    private async rejoinNow() {
        this.lift();
        try {
            await this.catchUp();
            await this.assertJournalHoldsOurs();
            await this.sendWaiting();
        } catch (error) {
            await this.layOn();
            this.tryLater();
            if (error instanceof Unreachable || error instanceof Unconfirmed || (error as Error).message === NOT_SENT) return;
            throw error;
        }
    }

    /** One save that holds every waiting one that still fits, and a note of each that does not. */
    private async sendWaiting() {
        // Those sent before without an answer, and since found in the history.
        const waiting = this.waiting.filter((one) => !one.instead.some((hash) => this.seenEntries.has(hash)));
        const changes: Change[] = [];
        for (const one of waiting) changes.push(await openWaiting(await this.cipher(one.epoch), one));
        let joined = !changes.length;
        for (let attempt = 0; attempt < ATTEMPTS && !joined; attempt++) {
            const db = this.database;
            db.record();
            let pages: PageChanges | null;
            try {
                for (const change of changes) {
                    const refused = join(db, change.changeset);
                    if (refused) this.noteRefused(change, refused);
                }
            } finally {
                pages = db.takeChanges();
            }
            try {
                if (pages && !await this.commit(pages)) continue;
            } catch (error) {
                if (error instanceof Unconfirmed) {
                    const hash = await sha256Hex(error.envelope);
                    this.waiting = waiting.map((one) => ({ ...one, instead: [...one.instead, hash] }));
                    await this.options.store.putWaiting!(this.waiting);
                }
                throw error;
            }
            joined = true;
        }
        // Others kept saving first: they stay here, and are tried again.
        if (!joined) throw new Error(NOT_SENT);
        this.waiting = [];
        await this.options.store.putWaiting!([]);
        this.cutOff = false;
        this.tellApart();
        this.options.onChange?.();
    }

    private noteRefused(change: Change, refused: Refusal) {
        this.database.prepare(`INSERT INTO sealed_review (saved_at, device, user_id, method, details, table_name, reason)
            VALUES (?, ?, ?, ?, ?, ?, ?)`)
            .run(change.at, this.options.device, change.userId, change.method, change.details, refused.table, refused.reason);
    }

    private tryLater() {
        if (this.retry || this.closed) return;
        this.retry = setTimeout(() => {
            this.retry = null;
            void this.rejoin().catch((error) => console.warn('[sealed] could not join what was saved apart', error))
                .finally(() => { if (this.cutOff) this.tryLater(); });
        }, this.options.rejoinEvery ?? REJOIN_MS);
    }

    /** Keeps ids aside for later, while the service is there. */
    private async replenish() {
        if (this.cutOff || !this.mayPart || !this.ids?.due()) return;
        await this.save(() => this.ids!.reserve()).catch((error) => console.warn('[sealed] no numbers were reserved', error));
    }

    private countIds() {
        if (this.mayPart) this.ids = new Ids(this.database, this.options.device);
    }

    /** The whole database as this device holds it, for an export. */
    copy(): Promise<Uint8Array> {
        return this.exclusively(async () => this.database.file.bytes().slice());
    }

    /** Approves another device. Returns what that device's join code must carry. */
    async addDevice(id: string, publicKeys: Uint8Array) {
        await this.change({ add: [id, toBase64Url(publicKeys)] });
        return this.joinDetails();
    }

    /** What a join code carries, for a device that is on the list. */
    joinDetails() {
        const { current: devices, former } = this.devices;
        return { devices, former, seen: this.at, keys: this.keys.map((key) => key.slice()) };
    }

    /**
     * Stops another device from saving or fetching, and moves the rest to a new
     * clinic key. The removed one keeps the records it already holds.
     */
    async removeDevice(id: string): Promise<void> {
        if (isRecoveryDevice(id)) throw new Error('The recovery code cannot be removed: nothing would open the records without a device');
        await this.change({ remove: id });
        await this.exclusively(() => this.confirmKey());
        // A new device must not be handed a copy that the removed one signed.
        await this.publishSnapshot();
    }

    /** Ends recovery codes, leaving at least one that works. */
    async removeRecovery(...ids: string[]): Promise<void> {
        if (!ids.length) return;
        const others = Object.keys(this.devices.current).filter((one) => isRecoveryDevice(one) && !ids.includes(one));
        if (!ids.every(isRecoveryDevice) || !others.length) throw new Error('A clinic keeps one recovery code');
        for (const id of ids) await this.change({ remove: id });
        await this.exclusively(() => this.confirmKey());
        await this.publishSnapshot();
    }

    /**
     * The devices not yet known to have followed the last removal. One that is
     * only switched off is among them. So is one that a dishonest service keeps
     * from seeing the removal: only a device that was given the new key can say so.
     */
    behind(): Promise<string[]> {
        return this.exclusively(async () => {
            const behind: string[] = [];
            for (const id of Object.keys(this.known.current)) {
                if (id !== this.options.device && !isRecoveryDevice(id) && !await this.confirmed(id)) behind.push(id);
            }
            return behind;
        });
    }

    private keyHeldBy(id: string): Promise<string> {
        const epoch = epochOf(this.known);
        return keyHeld(this.keys[epoch], id, { clinic: this.options.clinic, epoch });
    }

    private async confirmed(id: string): Promise<boolean> {
        // Before any removal there is nothing to have missed.
        if (!epochOf(this.known)) return true;
        const db = this.database;
        if (!db.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'sealed_key_held'`).get()) return false;
        const row = db.prepare('SELECT proof FROM sealed_key_held WHERE device = ?').get(id) as { proof: string } | undefined;
        return row?.proof === await this.keyHeldBy(id);
    }

    /** After a removal, one save that says this device holds the new key. Tried again later if it cannot be made now. */
    private async confirmKey(): Promise<void> {
        const { device } = this.options;
        if (this.closed || this.cutOff || await this.confirmed(device)) return;
        try {
            await this.save(async () => {
                // Again each time: another removal may have come first.
                const proof = await this.keyHeldBy(device);
                // Made here, not in a migration, so that only sealed records have it.
                this.database.exec('CREATE TABLE IF NOT EXISTS sealed_key_held (device TEXT PRIMARY KEY, proof TEXT NOT NULL)');
                this.database.prepare('INSERT OR REPLACE INTO sealed_key_held (device, proof) VALUES (?, ?)').run(device, proof);
            });
        } catch (error) {
            if (error instanceof SealedError || isRemoval(error)) throw error;
            console.warn('[sealed] could not say that this device has the new key', error);
        }
    }

    /** A save that changes the list of devices and nothing in the records. */
    private change(change: DeviceChange): Promise<void> {
        return this.exclusively(async () => {
            const { clinic, device } = this.options;
            if (this.cutOff) throw new Error(NEEDS_SERVICE);
            for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
                const size = this.database.file.size;
                let devices: Devices;
                try {
                    devices = changeDevices(this.known, change, device);
                } catch (error: any) {
                    throw new Error(error.message); // a mistake, not a history to refuse
                }
                const next: NewKey | undefined = 'remove' in change
                    ? { raw: globalThis.crypto.getRandomValues(new Uint8Array(CLINIC_KEY_BYTES)), wraps: {} }
                    : undefined;
                if (next) {
                    const purpose = { clinic, epoch: epochOf(devices) };
                    for (const [id, publicKeys] of Object.entries(devices.current)) {
                        next.wraps[id] = await wrapKey(next.raw, publicKeys, purpose);
                    }
                }
                const none = { sizeBefore: size, sizeAfter: size, pages: [], touched: new Map() };
                if (await this.commit(none, { change, next })) return;
            }
            throw new Error('NOT SAVED: other devices kept saving first. Try again.');
        });
    }

    /** True once the journal holds the save; false to run it again. */
    private async commit(changes: PageChanges, roster?: { change: DeviceChange; next?: NewKey }): Promise<boolean> {
        const db = this.database;
        const { clinic, device, signingKey, journal } = this.options;
        const r = roster?.change;
        let envelope: Uint8Array;
        let outcome;
        try {
            // A change of devices carries no pages, only any new keys.
            const body = roster ? encodeKeys(roster.next?.wraps) : await packChanges(db.file, changes);
            const epoch = epochOf(this.known);
            envelope = await seal(await this.cipher(epoch), signingKey,
                { v: 1, c: clinic, k: 'entry', n: this.position.n + 1, p: this.position.head, d: device, e: epoch, r }, body);
            outcome = await this.send(envelope);
        } catch (error) {
            db.undo(changes);
            throw error;
        }
        if (outcome.stored) {
            this.position = await follow(this.position, envelope);
            const { current, former } = r ? changeDevices(this.known, r, device) : this.known;
            const wraps = { ...this.known.wraps };
            if (roster?.next) {
                const next = epochOf({ current, former });
                this.keys[next] = roster.next.raw;
                wraps[next] = roster.next.wraps[device];
            }
            this.known = { ...this.position, current, former, wraps };
            await this.keep(envelope);
            const every = this.options.snapshotEvery ?? SNAPSHOT_EVERY;
            if (this.position.n % every === 0) void this.publishSnapshot().catch((error) => console.warn('[sealed] snapshot not published', error));
            return true;
        }
        db.undo(changes);
        try {
            const before = this.position.n;
            for (const entry of outcome.missed) await this.receive(entry);
            for (const entry of await journal.turn(this.position.n)) await this.receive(entry);
            // Refused with nothing to catch up on: the journal may have been wound back.
            if (this.position.n === before) await this.assertJournalHoldsOurs();
        } catch (error) {
            if (!(error instanceof Unreachable)) throw error;
            throw new Error(NOT_SENT);
        }
        return false;
    }

    /** The same envelope again is safe: the journal takes it once. */
    private async send(envelope: Uint8Array) {
        for (let attempt = 1; ; attempt++) {
            try {
                return await this.options.journal.append(envelope, this.position.n);
            } catch (error) {
                if (!(error instanceof Unreachable)) throw error;
                if (attempt === 3) throw new Unconfirmed(envelope);
                await pause(attempt * 1000);
            }
        }
    }

    /** The key to check that `device` signed something, if `devices` holds it. */
    private async signer(device: string, devices: Record<string, Uint8Array>): Promise<Roster> {
        if (!Object.prototype.hasOwnProperty.call(devices, device)) return {};
        const raw = devices[device];
        let key = this.imported.get(raw);
        if (!key) this.imported.set(raw, key = importRoster({ [device]: raw }).then((roster) => roster[device]));
        return { [device]: await key };
    }

    private assertStillApproved(devices: Devices) {
        if (!Object.prototype.hasOwnProperty.call(devices.current, this.options.device)) throw new SealedError(REMOVED);
    }

    private async attach(envelope: Uint8Array, from: 'local' | 'journal') {
        const { clinic } = this.options;
        const claimed = readHeader(envelope);
        const snapshot = { n: claimed.n, head: claimed.p };
        const newer = snapshot.n > this.known.n;
        const reached = newer ? await this.assertExtends(snapshot) : this.known;
        // What the service offers as an old copy must come from a device still approved.
        const signers = from === 'local' ? { ...reached.former, ...reached.current } : reached.current;
        if (newer && claimed.e !== epochOf(reached)) throw new SealedError('The snapshot is sealed with an old organisation key');
        const { header, plain } = await unseal(await this.cipher(claimed.e), await this.signer(claimed.d, signers), envelope, { c: clinic, k: 'snapshot' });
        const bytes = await decompress(plain, header.size!);
        if (bytes.length !== header.size) throw new SealedError('The snapshot is cut short');
        if (newer) this.known = { ...snapshot, current: reached.current, former: reached.former, wraps: reached.wraps };
        assertAgrees(snapshot, this.known);
        this.assertStillApproved(this.known);

        this.db?.close();
        this.db = new BrowserDatabase(this.options.sqlite3, { bytes, cacheMb: this.options.cacheMb });
        // An older copy is fine: the saves after it, or `upgrade`, bring it on.
        assertUnderstood(this.db);
        this.records.setDb(this.db);
        this.applied = [];
        this.countIds();
        this.position = snapshot;
    }

    /** Takes a newer copy from the journal when that is quicker than catching up. */
    private async jumpAhead() {
        const envelope = await this.options.journal.snapshot(this.position.n + (this.options.jumpAfter ?? JUMP_AFTER));
        if (!envelope) return;
        await this.attach(envelope, 'journal');
        await this.options.store.putSnapshot(envelope, this.known);
    }

    /**
     * A snapshot newer than anything seen must continue the history seen.
     * Returns the devices and keys at that point.
     */
    private async assertExtends(snapshot: Position): Promise<Anchor> {
        let position: Position = this.known;
        let reached = this.known;
        while (position.n < snapshot.n) {
            const steps = await this.options.journal.chainAfter(position.n);
            if (!steps.length) break;
            for (const step of steps.slice(0, snapshot.n - position.n)) {
                position = await link(position, step);
                if (step.changesDevices) reached = await this.changeAt(position.n, step.digest, reached);
            }
        }
        if (position.n !== snapshot.n || position.head !== snapshot.head) {
            throw new SealedError('The snapshot does not continue the history this device knows');
        }
        return reached;
    }

    /** The devices and keys after entry `n`, which the history says changed them. */
    private async changeAt(n: number, digest: Uint8Array, anchor: Anchor): Promise<Anchor> {
        const refuse = () => new SealedError(`The change of devices at entry ${n} cannot be checked`);
        const envelope = await this.options.journal.entry(n);
        if (!envelope || (await sha256(envelope)).some((byte, i) => byte !== digest[i])) throw refuse();
        const { r, d, e } = readHeader(envelope);
        if (!r || e !== epochOf(anchor)) throw refuse();
        const { plain } = await unseal(await this.cipher(e), await this.signer(d, anchor.current), envelope, { c: this.options.clinic, k: 'entry' });
        return this.changed(anchor, r, d, plain);
    }

    /** `anchor` with the devices and keys that the entry by `by` leaves. */
    private async changed(anchor: Anchor, change: DeviceChange, by: string, body: Uint8Array): Promise<Anchor> {
        const devices = changeDevices(anchor, change, by);
        const next = { ...anchor, current: devices.current, former: devices.former };
        this.assertStillApproved(next);
        if ('remove' in change) {
            const { epoch, wrapped } = await this.receiveKey(body, devices);
            next.wraps = { ...anchor.wraps, [epoch]: wrapped };
        }
        return next;
    }

    /**
     * Catching up finds nothing both when the journal is level with this
     * device and when it has been wound back, so ask for our last entry. A
     * journal restored from an older copy is given back what it lost.
     */
    private async assertJournalHoldsOurs() {
        if (!this.position.n) return;
        let [last] = await this.options.journal.entriesAfter(this.position.n - 1);
        if (!last) {
            await this.giveBack();
            [last] = await this.options.journal.entriesAfter(this.position.n - 1);
        }
        if (!last) throw new SealedError(`An old copy was offered: the service no longer holds entry ${this.position.n}`);
        const held = await follow({ n: this.position.n - 1, head: readHeader(last).p }, last);
        if (held.head !== this.position.head) {
            throw new SealedError('This is a different history from the one this device knows');
        }
    }

    /**
     * Sends the entries this device kept, oldest first. Those the journal
     * holds are taken as they are; it may stop short, when this device's own
     * copy no longer reaches back far enough or others have saved since.
     */
    private async giveBack() {
        const { entries } = await this.options.store.load();
        for (const envelope of entries) {
            if (readHeader(envelope).n > this.position.n) break;
            if (!await this.options.journal.giveBack(envelope)) break;
        }
    }

    private async apply(envelope: Uint8Array, store = true) {
        const db = this.database;
        const next = await follow(this.position, envelope);
        assertAgrees(next, this.known);
        const { r, d, e } = readHeader(envelope);
        // Past what is known, only a current device may save, with the key now in
        // use. Up to there the history itself vouches.
        const fresh = next.n > this.known.n;
        const signers = fresh ? this.known.current : { ...this.known.former, ...this.known.current };
        if (fresh && e !== epochOf(this.known)) throw new SealedError(`Entry ${next.n} is sealed with an old organisation key`);
        const { plain } = await unseal(await this.cipher(e), await this.signer(d, signers), envelope, { c: this.options.clinic, k: 'entry' });
        const reached = fresh && r ? await this.changed(this.known, r, d, plain) : this.known;
        if (!r) {
            await applyChanges(db.file, plain);
            db.reload();
            assertUnderstood(db);
        }
        this.position = next;
        if (fresh) this.known = { ...reached, ...next };
        if (this.mayPart) await this.remember(envelope);
        if (store) await this.keep(envelope);
    }

    private async remember(envelope: Uint8Array) {
        this.seenEntries.add(await sha256Hex(envelope));
        if (this.seenEntries.size > SEEN_KEPT) this.seenEntries.delete(this.seenEntries.values().next().value!);
    }

    /** Keeps the entry just reached, and what this device has now seen. */
    private async keep(envelope: Uint8Array) {
        try {
            await this.options.store.putEntry(this.position.n, envelope, this.known);
        } catch (error) {
            // The journal has it; it is fetched again next time.
            console.warn('[sealed] could not keep a copy on this device', error);
        }
    }

    /** Applies an entry if it is the next one, fetching any before it. */
    private async receive(envelope: Uint8Array) {
        const { n } = readHeader(envelope);
        if (n <= this.position.n) return;
        if (n === this.position.n + 1) await this.apply(envelope);
        else await this.catchUp();
    }

    private async catchUp() {
        for (;;) {
            const before = this.position.n;
            const entries = await this.options.journal.entriesAfter(before);
            if (!entries.length) return;
            for (const entry of entries) {
                if (readHeader(entry).n === this.position.n + 1) await this.apply(entry);
            }
            if (this.position.n === before) throw new SealedError(`The service is leaving out entry ${before + 1}`);
        }
    }

    private async packSnapshot(): Promise<Uint8Array> {
        const { clinic, device, signingKey } = this.options;
        const epoch = epochOf(this.known);
        const bytes = this.database.file.bytes().slice();
        const header = { v: 1 as const, c: clinic, k: 'snapshot' as const, n: this.position.n, p: this.position.head, d: device, e: epoch, size: bytes.length };
        return seal(await this.cipher(epoch), signingKey, header, await compress(bytes));
    }

    private async keepSnapshot() {
        await this.options.store.putSnapshot(await this.packSnapshot(), this.known);
    }

    /** Gives the journal a fresh copy, so that new devices have less to replay. */
    publishSnapshot(): Promise<void> {
        return this.exclusively(async () => {
            if (this.cutOff) return;
            const envelope = await this.packSnapshot();
            await this.options.journal.putSnapshot(envelope);
            await this.options.store.putSnapshot(envelope, this.known);
        });
    }

    /** Applies other devices' saves as they arrive, reconnecting as needed. */
    async listen(): Promise<void> {
        let wait = 1000;
        while (!this.closed && !this.alarm) {
            const stop = this.live = new AbortController();
            let quiet = setTimeout(() => stop.abort(), QUIET_MS);
            try {
                const response = await this.options.journal.live(this.position.n, stop.signal);
                // Connected again, perhaps to a journal restored from an older copy.
                await this.exclusively(async () => {
                    if (this.cutOff) await this.rejoinNow();
                    else await this.assertJournalHoldsOurs();
                    await this.confirmKey();
                });
                const reader = response.body!.getReader();
                const frames = new FrameReader();
                for (;;) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    clearTimeout(quiet);
                    quiet = setTimeout(() => stop.abort(), QUIET_MS);
                    wait = 1000;
                    for (const envelope of frames.push(value)) await this.accept(envelope);
                    // Also on a quiet stream's heartbeat, so that one that could not be saved is tried again.
                    await this.exclusively(() => this.confirmKey());
                }
            } catch (error) {
                if (error instanceof SealedError || isRemoval(error)) this.raise((error as Error).message);
            } finally {
                clearTimeout(quiet);
            }
            if (!this.closed && !this.alarm) await pause(wait);
            wait = Math.min(wait * 2, 30_000);
        }
    }

    private accept(envelope: Uint8Array) {
        return this.exclusively(async () => {
            const before = this.position.n;
            // Others' saves go under this device's waiting ones, not over them.
            if (this.cutOff) await this.rejoinNow();
            else await this.receive(envelope);
            if (this.position.n !== before) this.options.onChange?.();
        });
    }

    /** A screen can ask for more at once than the journal holds for one device. */
    private readonly inTurn = atOnce(CALLS_AT_ONCE);

    /** Asks the clinic computer `to` to run a method that needs its outside connections. */
    async ask(to: string, method: string, args: unknown[], actor: RequestContext): Promise<unknown> {
        void this.database; // throws unless the records are open and trusted
        try {
            return await this.inTurn(() => askDevice(this.callContext(), to, method, args, actor));
        } catch (error) {
            if (isRemoval(error)) this.raise((error as Error).message);
            throw error;
        }
    }

    /** As the clinic computer: takes other devices' calls until the device closes. */
    async answer(handle: CallHandler, options?: AnswerOptions): Promise<void> {
        this.answering?.abort();
        const stop = this.answering = new AbortController();
        if (this.closed) return;
        try {
            await answerCalls(this.callContext(), handle, stop.signal, options);
        } catch (error) {
            this.raise((error as Error).message);
        }
    }

    /** Catches up to save `n`, waiting `ms` at most; the live stream brings it otherwise. */
    async reach(n: number, ms = REACH_MS): Promise<void> {
        if (this.position.n >= n) return;
        let timer: ReturnType<typeof setTimeout>;
        const caughtUp = this.exclusively(async () => {
            const before = this.position.n;
            if (before >= n) return;
            if (this.cutOff) await this.rejoinNow();
            else await this.catchUp();
            if (this.position.n !== before) this.options.onChange?.();
        }).catch((error) => console.warn('[sealed] could not catch up', error));
        await Promise.race([caughtUp, new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); })]);
        clearTimeout(timer!);
    }

    private callContext(): CallContext {
        const { clinic, device, signingKey, boxKey, journal } = this.options;
        return {
            clinic, device, signingKey, boxKey, journal,
            devices: () => this.known.current,
            at: () => this.position.n,
            reach: (n) => this.reach(n)
        };
    }

    /** The files this organisation's devices keep on the service, apart from the records and removable. */
    get files(): JournalClient { return this.options.journal; }

    /** Milliseconds since 1970, by the service's clock where this device's is far out. */
    now(): number { return this.options.journal.nowMs(); }

    /** Seals something kept beside the records, for `purpose` only, under the clinic key now in use. */
    async sealFile(purpose: string, plain: Uint8Array): Promise<Uint8Array> {
        const epoch = this.epoch;
        const head = new Uint8Array(4);
        new DataView(head.buffer).setUint32(0, epoch);
        const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
        const sealed = await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: head }, await this.fileKey(purpose, epoch), plain);
        return concatBytes([head, iv, new Uint8Array(sealed)]);
    }

    async openFile(purpose: string, sealed: Uint8Array): Promise<Uint8Array> {
        if (sealed.length < 32) throw new Error('The file is cut short');
        const head = sealed.slice(0, 4);
        const epoch = new DataView(head.buffer).getUint32(0);
        // Sealed after a removal that this device has yet to hear of.
        if (epoch > this.epoch) await this.reach(this.at.n + 1);
        const key = await this.fileKey(purpose, epoch);
        return new Uint8Array(await globalThis.crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: sealed.slice(4, 16), additionalData: head }, key, sealed.slice(16)));
    }

    private fileKey(purpose: string, epoch: number): Promise<CryptoKey> {
        const raw = this.keys[epoch];
        if (!raw) throw new Error('This device has not caught up yet. Try again.');
        return fileKey(raw, purpose, { clinic: this.options.clinic, epoch });
    }

    /** A hash of the whole database, the same on devices that are level. */
    fingerprint(): Promise<{ n: number; database: string }> {
        return this.exclusively(async () => ({ n: this.position.n, database: await sha256Hex(this.database.file.bytes().slice()) }));
    }

    close() {
        this.closed = true;
        if (this.retry) clearTimeout(this.retry);
        this.live?.abort();
        this.answering?.abort();
        this.db?.close();
        this.db = null;
        this.options.store.close();
    }

    private raise(message: string) {
        this.alarm = message;
        this.options.onAlarm?.(message);
    }

    private exclusively<T>(work: () => Promise<T>): Promise<T> {
        const result = this.tail.then(async () => {
            try {
                return await work();
            } catch (error) {
                // Once something is refused, nothing more is saved on top of it.
                if ((error instanceof SealedError || isRemoval(error)) && this.db && !this.alarm) this.raise((error as Error).message);
                throw error;
            }
        });
        this.tail = result.catch(() => undefined);
        return result;
    }
}
