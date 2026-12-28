/**
 * The journal on disk. One folder per clinic:
 *
 *     clinic.json        the approved devices' public keys
 *     entries/<n>        sealed saves, numbered from 1, never rewritten
 *     snapshots/<n>      sealed copies of the database as of entry n
 *     snapshots/<n>.list the parts of a copy sent in parts
 *     snapshots/parts/   those parts, each under its name, shared by the copies
 *     recovery/<device>  where the recovery of that recovery device is filed
 *     organisation       the Organisation ID that staff find the clinic by
 *     files/<name>       sealed files the devices change and remove, not copied to backups
 *
 * Beside the clinics, under names no clinic can take:
 *
 *     .invites/<hash>         an invitation to sign up one clinic
 *     .invites/<hash>.used    the clinic that used it
 *     .recovery/<locator>     a clinic's recovery, sealed under its code
 *     .organisations/<id>     the clinic with that Organisation ID
 *
 * A file is complete and on disk before it takes its name, so a crash leaves
 * either the whole entry or none of it.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { fromBase64Url, toBase64Url } from '../../shared/sealed/bytes';
import { ID_PATTERN } from '../../shared/sealed/envelope';
import { ORGANISATION_PATTERN } from '../../shared/sealed/join';
import { FILE_NAME_PATTERN } from '../../shared/sealed/files';
import { PART_PATTERN, unpackNames } from '../../shared/sealed/parts';
import { DEVICE_KEY_BYTES } from '../../shared/sealed/keys';
import { LOCATOR_PATTERN } from '../../shared/sealed/recovery';

const SNAPSHOTS_KEPT = 2;
/** A part that no copy names may belong to one still being sent, or being fetched, for this long. */
const PART_KEPT_MS = 24 * 60 * 60 * 1000;

const nameOf = (n: number) => String(n).padStart(12, '0');
const numberOf = (name: string) => /^\d{12}$/.test(name) ? Number(name) : null;
const isMissing = (error: any) => error?.code === 'ENOENT';
const safeId = (device: string) => {
    if (!ID_PATTERN.test(device) || device.startsWith('.')) throw new Error('Not a device id');
    return device;
};

export class JournalStore {
    constructor(private readonly root: string) { }

    private folder(clinic: string, ...rest: string[]) {
        if (!ID_PATTERN.test(clinic)) throw new Error('Not a clinic id');
        return path.join(this.root, clinic, ...rest);
    }

    /** Registers a clinic and its devices. Refuses an id that is taken. */
    async createClinic(clinic: string, devices: Record<string, Uint8Array>) {
        await this.makeFolders(clinic, devices);
        if (!await this.writeDevices(clinic, devices)) throw new Error(`Clinic ${clinic} already exists`);
    }

    /**
     * A clinic with its first snapshot, which is on disk before the clinic
     * exists. Safe to run again for the same clinic.
     */
    async addClinic(clinic: string, devices: Record<string, Uint8Array>, snapshot: Uint8Array) {
        await this.makeFolders(clinic, devices);
        await this.addSnapshot(clinic, 0, snapshot);
        await this.writeDevices(clinic, devices);
    }

    private async makeFolders(clinic: string, devices: Record<string, Uint8Array>) {
        for (const [id, key] of Object.entries(devices)) {
            if (!ID_PATTERN.test(id) || key.length !== DEVICE_KEY_BYTES) throw new Error(`Not a device: ${id}`);
        }
        await fs.mkdir(this.folder(clinic, 'entries'), { recursive: true });
        await fs.mkdir(this.folder(clinic, 'snapshots'), { recursive: true });
    }

    private writeDevices(clinic: string, devices: Record<string, Uint8Array>) {
        const json = JSON.stringify({ devices: Object.fromEntries(Object.entries(devices).map(([id, key]) => [id, toBase64Url(key)])) });
        return this.writeNew(this.folder(clinic, 'clinic.json'), Buffer.from(json));
    }

    /** What every device's half of its key is worked out from: made once, and copied with everything else here. */
    async halfKey(): Promise<Buffer> {
        const file = path.join(this.root, '.half-key');
        await this.writeNew(file, randomBytes(32));
        return fs.readFile(file);
    }

    /** A code that lets one clinic sign up. Only its hash is kept. */
    async createInvite(): Promise<string> {
        const invite = randomBytes(16).toString('base64url');
        await fs.mkdir(path.join(this.root, '.invites'), { recursive: true });
        await this.writeNew(this.inviteFile(invite), Buffer.alloc(0));
        return invite;
    }

    /** Takes an unused invitation back. False if there is none, or a clinic used it. */
    async cancelInvite(invite: string): Promise<boolean> {
        if (!await this.hasInvite(invite)) return false;
        const file = this.inviteFile(invite);
        // Taken the way a clinic takes it, so that a sign-up and this cannot both win.
        if (!await this.writeNew(`${file}.used`, Buffer.from('cancelled'))) return false;
        await fs.rm(file, { force: true });
        return true;
    }

    /**
     * Removes everything kept for a clinic, for good, and says what to remove
     * from the copies (as names under the journal). `found` is false when the
     * disk held nothing: the names still stand, so that a removal cut short can
     * be run again.
     */
    async eraseClinic(clinic: string): Promise<{ found: boolean; gone: string[] }> {
        // One clinic's folder and nothing else: no path, and no name of the journal's own.
        if (!/^clinic-[A-Za-z0-9_-]+$/.test(clinic)) throw new Error('Not a clinic id');
        const folder = this.folder(clinic);
        const found = await fs.access(folder).then(() => true, () => false);
        const gone: string[] = [];
        const notes = found ? await fs.readdir(this.folder(clinic, 'recovery')).catch((error) => {
            if (isMissing(error)) return [] as string[];
            throw error;
        }) : [];
        for (const note of notes) {
            const locator = await fs.readFile(this.folder(clinic, 'recovery', note), 'utf8');
            if (!LOCATOR_PATTERN.test(locator)) continue; // a half-written file
            await fs.rm(this.recoveryFile(locator), { force: true });
            gone.push(`.recovery/${locator}`);
        }
        const organisation = found ? await this.read(this.folder(clinic, 'organisation')) : null;
        if (organisation && ORGANISATION_PATTERN.test(organisation)) {
            await fs.rm(this.organisationFile(organisation), { force: true });
            gone.push(`.organisations/${organisation}`);
        }
        await fs.rm(folder, { recursive: true, force: true });
        return { found, gone: [...gone, `${clinic}/`] };
    }

    /** The clinic with that Organisation ID, or null. */
    async clinicWith(organisation: string): Promise<string | null> {
        return ORGANISATION_PATTERN.test(organisation) ? this.read(this.organisationFile(organisation)) : null;
    }

    /** A clinic's Organisation ID: made when first asked for, then kept for good. */
    async organisationOf(clinic: string): Promise<string> {
        const mine = this.folder(clinic, 'organisation');
        await fs.mkdir(path.join(this.root, '.organisations'), { recursive: true });
        for (;;) {
            const kept = await this.read(mine);
            if (kept) {
                // In case a copy brought back the clinic without it.
                await this.writeNew(this.organisationFile(kept), Buffer.from(clinic));
                return kept;
            }
            const made = String(randomInt(100_000_000_000, 1_000_000_000_000));
            // Claimed first, so that no two clinics are given one.
            if (!await this.writeNew(this.organisationFile(made), Buffer.from(clinic))) continue;
            if (await this.writeNew(mine, Buffer.from(made))) return made;
            // Another request for this clinic got there first.
            await fs.rm(this.organisationFile(made), { force: true });
        }
    }

    private organisationFile(organisation: string) {
        if (!ORGANISATION_PATTERN.test(organisation)) throw new Error('Not an Organisation ID');
        return path.join(this.root, '.organisations', organisation);
    }

    private async read(file: string): Promise<string | null> {
        try {
            return await fs.readFile(file, 'utf8');
        } catch (error) {
            if (isMissing(error)) return null;
            throw error;
        }
    }

    writable(): Promise<boolean> {
        return fs.access(this.root, fs.constants.W_OK).then(() => true, () => false);
    }

    hasInvite(invite: string): Promise<boolean> {
        return fs.access(this.inviteFile(invite)).then(() => true, () => false);
    }

    /** Ties an invitation to the first clinic that uses it. False for any other. */
    async claimInvite(invite: string, clinic: string): Promise<boolean> {
        if (!await this.hasInvite(invite)) return false;
        const used = `${this.inviteFile(invite)}.used`;
        return await this.writeNew(used, Buffer.from(clinic)) || await fs.readFile(used, 'utf8') === clinic;
    }

    /** False when something else is filed under that name. The same again is fine. */
    async addRecovery(locator: string, sealed: Uint8Array): Promise<boolean> {
        const file = this.recoveryFile(locator);
        await fs.mkdir(path.dirname(file), { recursive: true });
        return await this.writeNew(file, sealed) || (await fs.readFile(file)).equals(sealed);
    }

    /**
     * Files the recovery of one of a clinic's recovery devices, noting whose it
     * is so that it can be dropped with the device. False when the name is taken.
     */
    async keepRecovery(clinic: string, device: string, locator: string, sealed: Uint8Array): Promise<boolean> {
        const note = this.folder(clinic, 'recovery', safeId(device));
        this.recoveryFile(locator); // refuses a bad name before anything is written
        await fs.mkdir(path.dirname(note), { recursive: true });
        const noted = await fs.readFile(note, 'utf8').catch((error) => {
            if (isMissing(error)) return null;
            throw error;
        });
        if (noted !== null) return noted === locator && this.addRecovery(locator, sealed);
        // Only a name nobody has, looked at before the note is written: a note
        // left by a crash must never name another's, which dropping would take.
        if (await this.recovery(locator)) return false;
        // The note first: a sealed recovery that nothing names could never be dropped.
        if (!await this.writeNew(note, Buffer.from(locator))) return false;
        if (await this.addRecovery(locator, sealed)) return true;
        await fs.rm(note, { force: true });
        return false;
    }

    /** Forgets the recovery of a device that was removed. */
    async dropRecovery(clinic: string, device: string): Promise<void> {
        const note = this.folder(clinic, 'recovery', safeId(device));
        let locator: string;
        try {
            locator = await fs.readFile(note, 'utf8');
        } catch (error) {
            if (isMissing(error)) return;
            throw error;
        }
        await fs.rm(this.recoveryFile(locator), { force: true });
        await fs.rm(note, { force: true });
    }

    async recovery(locator: string): Promise<Buffer | null> {
        try {
            return await fs.readFile(this.recoveryFile(locator));
        } catch (error) {
            if (isMissing(error)) return null;
            throw error;
        }
    }

    private inviteFile(invite: string) {
        return path.join(this.root, '.invites', createHash('sha256').update(invite).digest('hex'));
    }

    private recoveryFile(locator: string) {
        if (!LOCATOR_PATTERN.test(locator)) throw new Error('Not a recovery locator');
        return path.join(this.root, '.recovery', locator);
    }

    async devices(clinic: string): Promise<Record<string, Uint8Array> | null> {
        try {
            const { devices } = JSON.parse(await fs.readFile(this.folder(clinic, 'clinic.json'), 'utf8'));
            return Object.fromEntries(Object.entries(devices as Record<string, string>).map(([id, key]) => [id, fromBase64Url(key)]));
        } catch (error) {
            if (isMissing(error)) return null;
            throw error;
        }
    }

    /** The number of the last entry. Refuses a journal with a hole in it. */
    async lastEntry(clinic: string): Promise<number> {
        const numbers = await this.numbers(clinic, 'entries');
        numbers.forEach((n, i) => {
            if (n !== i + 1) throw new Error(`The journal of ${clinic} is missing entry ${i + 1}`);
        });
        return numbers.length;
    }

    entry(clinic: string, n: number): Promise<Buffer> {
        return fs.readFile(this.folder(clinic, 'entries', nameOf(n)));
    }

    /** False when that number is already taken. */
    addEntry(clinic: string, n: number, envelope: Uint8Array): Promise<boolean> {
        return this.writeNew(this.folder(clinic, 'entries', nameOf(n)), envelope);
    }

    /** The copies kept, newest first, each with its list of parts if it has one. */
    async *snapshots(clinic: string): AsyncGenerator<{ envelope: Buffer; list: Buffer | null }> {
        for (const n of (await this.numbers(clinic, 'snapshots')).reverse()) {
            const envelope = await this.readIfThere(this.folder(clinic, 'snapshots', nameOf(n)));
            if (envelope) yield { envelope, list: await this.readIfThere(this.listFile(clinic, n)) };
        }
    }

    /** Keeps the newest few; entries are all kept. */
    async addSnapshot(clinic: string, n: number, envelope: Uint8Array, list?: Uint8Array) {
        // Devices make the same list of the same records, so one already there will do.
        if (list) await this.writeNew(this.listFile(clinic, n), list);
        await this.writeNew(this.folder(clinic, 'snapshots', nameOf(n)), envelope);
        const numbers = await this.numbers(clinic, 'snapshots');
        for (const old of numbers.slice(0, -SNAPSHOTS_KEPT)) {
            await fs.rm(this.folder(clinic, 'snapshots', nameOf(old)), { force: true });
            await fs.rm(this.listFile(clinic, old), { force: true });
        }
    }

    part(clinic: string, name: string): Promise<Buffer | null> {
        return this.readIfThere(this.partFile(clinic, name));
    }

    /** Of the parts named, those not here. The others are kept for another day. */
    async missingParts(clinic: string, names: string[]): Promise<string[]> {
        const missing: string[] = [];
        const now = new Date();
        for (const name of names) {
            await fs.utimes(this.partFile(clinic, name), now, now).catch((error) => {
                if (!isMissing(error)) throw error;
                missing.push(name);
            });
        }
        return missing;
    }

    /** False when it is already here. */
    async addPart(clinic: string, name: string, contents: Uint8Array): Promise<boolean> {
        const file = this.partFile(clinic, name);
        await fs.mkdir(path.dirname(file), { recursive: true });
        return this.writeNew(file, contents);
    }

    /** Clears the parts that no copy names any more, and says what is left takes. */
    async tidyParts(clinic: string, keptMs = PART_KEPT_MS): Promise<number> {
        const folder = this.folder(clinic, 'snapshots', 'parts');
        const names = await fs.readdir(folder).catch((error) => {
            if (isMissing(error)) return [] as string[];
            throw error;
        });
        const named = new Set<string>();
        for await (const { list } of this.snapshots(clinic)) if (list) for (const name of unpackNames(list)) named.add(name);
        let bytes = 0;
        for (const name of names) {
            const { size, mtimeMs } = await fs.stat(path.join(folder, name));
            if (!named.has(name) && Date.now() - mtimeMs >= keptMs) await fs.rm(path.join(folder, name), { force: true });
            else bytes += size;
        }
        return bytes;
    }

    private listFile(clinic: string, n: number) {
        return this.folder(clinic, 'snapshots', `${nameOf(n)}.list`);
    }

    private partFile(clinic: string, name: string) {
        if (!PART_PATTERN.test(name)) throw new Error('Not a part');
        return this.folder(clinic, 'snapshots', 'parts', name);
    }

    private readIfThere(file: string): Promise<Buffer | null> {
        return fs.readFile(file).catch((error) => {
            if (isMissing(error)) return null;
            throw error;
        });
    }

    file(clinic: string, name: string): Promise<Buffer | null> {
        return this.readIfThere(this.filePath(clinic, name));
    }

    /** Unlike everything else here, it takes the place of what was there. */
    async replaceFile(clinic: string, name: string, contents: Uint8Array): Promise<void> {
        const file = this.filePath(clinic, name);
        await fs.mkdir(path.dirname(file), { recursive: true });
        const temporary = await this.writeTemporary(file, contents);
        try {
            await fs.rename(temporary, file);
        } catch (error) {
            await fs.rm(temporary, { force: true });
            throw error;
        }
        await syncFolder(path.dirname(file));
    }

    removeFile(clinic: string, name: string): Promise<void> {
        return fs.rm(this.filePath(clinic, name), { force: true });
    }

    /** What the devices keep, with when each file was last written. Clears what a crash left half written. */
    async files(clinic: string): Promise<Array<{ name: string; bytes: number; writtenAt: number }>> {
        const folder = this.folder(clinic, 'files');
        const names = await fs.readdir(folder).catch((error) => {
            if (isMissing(error)) return [] as string[];
            throw error;
        });
        const found = [];
        for (const name of names) {
            if (!FILE_NAME_PATTERN.test(name)) {
                await fs.rm(path.join(folder, name), { force: true });
                continue;
            }
            const { size, mtimeMs } = await fs.stat(path.join(folder, name));
            found.push({ name, bytes: size, writtenAt: mtimeMs });
        }
        return found;
    }

    private filePath(clinic: string, name: string) {
        if (!FILE_NAME_PATTERN.test(name)) throw new Error('Not a file name');
        return this.folder(clinic, 'files', name);
    }

    private async numbers(clinic: string, kind: 'entries' | 'snapshots'): Promise<number[]> {
        const names = await fs.readdir(this.folder(clinic, kind));
        return names.map(numberOf).filter((n): n is number => n !== null).sort((a, b) => a - b);
    }

    /** Writes a file that must not exist yet. False when it does. */
    private async writeNew(file: string, contents: Uint8Array): Promise<boolean> {
        const temporary = await this.writeTemporary(file, contents);
        try {
            // Unlike a rename, a link never replaces what is there.
            await fs.link(temporary, file);
        } catch (error: any) {
            if (error?.code === 'EEXIST') return false;
            throw error;
        } finally {
            await fs.rm(temporary, { force: true });
        }
        await syncFolder(path.dirname(file));
        return true;
    }

    private async writeTemporary(file: string, contents: Uint8Array): Promise<string> {
        const temporary = `${file}.${randomUUID()}.tmp`;
        const handle = await fs.open(temporary, 'wx', 0o600);
        try {
            await handle.writeFile(contents);
            await handle.sync();
        } finally {
            await handle.close();
        }
        return temporary;
    }
}

/** Makes the new name itself durable. Windows has no such call. */
async function syncFolder(folder: string) {
    if (process.platform === 'win32') return;
    const handle = await fs.open(folder, 'r');
    try {
        await handle.sync();
    } finally {
        await handle.close();
    }
}
