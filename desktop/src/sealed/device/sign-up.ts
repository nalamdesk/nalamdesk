/**
 * Starting a clinic, and getting back into one with a recovery code. Both
 * happen wholly on the device: the service is sent public keys, a sealed empty
 * database and a sealed recovery, none of which it can open.
 */
import { DatabaseService } from '../../main/services/DatabaseService';
import { compress, hex, toBase64Url } from '../../shared/sealed/bytes';
import { NO_ENTRY, seal } from '../../shared/sealed/envelope';
import { CLINIC_KEY_BYTES } from '../../shared/sealed/keys';
import {
    isRecoveryDevice, newRecoveryCode, openRecovery, RECOVERY_CODES, RECOVERY_DEVICE_PREFIX, recoveryLocator, sealRecovery
} from '../../shared/sealed/recovery';
import { decodeTicket, encodeTicket, importClinicKey } from '../../shared/sealed/ticket';
import { BrowserDatabase } from '../engine/database';
import type { Sqlite3 } from '../engine/load-sqlite';
import { importBoxKey, importSigningKey, newDeviceKeys } from './device-keys';
import { openExport } from './export-file';
import { fetchRecovery, JournalClient, JournalError, sendSignUp, Unreachable } from './journal-client';
import { MemoryStore } from './local-store';
import { SealedDevice, type SealedDeviceOptions } from './sealed-device';
import { assertPassword } from './staff';

const randomId = (prefix: string) => prefix + hex(globalThis.crypto.getRandomValues(new Uint8Array(8)));

const REPLACED = 'That recovery code was used or replaced. Use another one.';

const recoveryDevices = (devices: Record<string, unknown>) => Object.keys(devices).filter(isRecoveryDevice);

/** A recovery code for the recovery device `device`, and what to file under it. */
async function sealFor(device: string, keys: Awaited<ReturnType<typeof newDeviceKeys>>, ticket: string) {
    const code = await newRecoveryCode();
    const exported = async (privateKey: CryptoKey) => new Uint8Array(await globalThis.crypto.subtle.exportKey('pkcs8', privateKey));
    const sealed = await sealRecovery(code, { ticket, device, signingKey: await exported(keys.signingKey), boxKey: await exported(keys.boxKey) });
    return { code, locator: await recoveryLocator(code), sealed };
}

/** The first account: the one that can then add the rest. */
export interface FirstAdmin {
    name: string;
    username: string;
    password: string;
}

/** The records of a clinic that has seen nobody yet, with its administrator. */
async function emptyRecords(sqlite3: Sqlite3, admin: FirstAdmin, clinicName?: string): Promise<Uint8Array> {
    const db = new BrowserDatabase(sqlite3);
    try {
        const records = new DatabaseService();
        records.setDb(db);
        await records.migrate({ skipBackup: true });
        if (clinicName?.trim()) records.saveSettings({ clinic_name: clinicName.trim() });
        const { name, username, password } = admin;
        const added: any = await records.saveUser({ name, username, password, role: 'admin' });
        await records.setOwnPassword(Number(added.lastInsertRowid), password);
        return db.file.bytes().slice();
    } finally {
        db.close();
    }
}

/** What making a new clinic takes, whatever it starts out holding. */
export interface NewClinic {
    sqlite3: Sqlite3;
    /** The service, for example `https://records.example.in`. */
    origin: string;
    invite: string;
    /** This device, which becomes the clinic's first. */
    device: { id: string; publicKeys: Uint8Array; signingKey: CryptoKey };
    fetch?: typeof fetch;
}

export interface SignUpOptions extends NewClinic {
    admin: FirstAdmin;
    /** What receipts and the other printouts are headed with. */
    clinicName?: string;
}

export interface SignedUp {
    /** What this device opens the clinic with. */
    ticket: string;
    /** To be kept away from the devices. Shown this once. */
    recoveryCodes: string[];
}

/** A clinic that has seen nobody yet. */
export async function signUp(options: SignUpOptions): Promise<SignedUp> {
    const { sqlite3, admin } = options;
    if (!admin.name.trim() || !admin.username.trim()) throw new Error('Give the administrator a name and a username');
    assertPassword('admin', admin.password);
    return startClinic(options, await emptyRecords(sqlite3, admin, options.clinicName));
}

export interface RestoreOptions extends NewClinic {
    /** An export file, and the password it was made with. */
    file: Uint8Array;
    password: string;
}

/**
 * A clinic that starts out with the records in an export file. It is a new one:
 * new keys and new recovery codes, and the staff accounts that the file holds.
 */
export async function restore(options: RestoreOptions): Promise<SignedUp> {
    const { sqlite3, file, password } = options;
    const db = new BrowserDatabase(sqlite3, { bytes: await openExport(password, file) });
    let bytes: Uint8Array;
    try {
        const records = new DatabaseService();
        records.setDb(db);
        // Refuses records that a newer NalamDesk has written.
        await records.migrate({ skipBackup: true });
        if (db.pragma('quick_check', { simple: true }) !== 'ok') throw new Error('The records in that file are damaged');
        if (!db.prepare('SELECT 1 FROM users WHERE org_admin = 1 AND active = 1').get()) {
            throw new Error('The records in that file have no administrator');
        }
        // The new clinic has new devices: no computer of the old one is its
        // clinic computer, and a pairing made for the old one is not carried over.
        records.clearSealedConnector();
        db.prepare('DELETE FROM cloud_device').run();
        records.logAudit('RECORDS_RESTORED', 'users', null, null, 'Started a clinic from an export file');
        bytes = db.file.bytes().slice();
    } finally {
        db.close();
    }
    return startClinic(options, bytes);
}

async function startClinic(options: NewClinic, bytes: Uint8Array): Promise<SignedUp> {
    const { origin, invite, device } = options;
    const clinic = randomId('clinic-');
    const key = globalThis.crypto.getRandomValues(new Uint8Array(CLINIC_KEY_BYTES));
    const holders = await Promise.all(Array.from({ length: RECOVERY_CODES },
        async () => ({ id: randomId(RECOVERY_DEVICE_PREFIX), keys: await newDeviceKeys(true) })));
    const devices = Object.fromEntries([[device.id, device.publicKeys], ...holders.map(({ id, keys }) => [id, keys.publicKeys] as const)]);
    const ticket = encodeTicket({ clinic, keys: [key], devices, seen: { n: 0, head: NO_ENTRY } });

    const header = { v: 1 as const, c: clinic, k: 'snapshot' as const, n: 0, p: NO_ENTRY, d: device.id, e: 0, size: bytes.length };
    const snapshot = await seal(await importClinicKey(key), device.signingKey, header, await compress(bytes));

    const made = await Promise.all(holders.map(async ({ id, keys }) => ({ device: id, ...await sealFor(id, keys, ticket) })));

    await sendSignUp(origin, invite, {
        clinic,
        devices: Object.fromEntries(Object.entries(devices).map(([id, publicKeys]) => [id, toBase64Url(publicKeys)])),
        snapshot: toBase64Url(snapshot),
        recoveries: made.map(({ device, locator, sealed }) => ({ device, locator, sealed: toBase64Url(sealed) }))
    }, options.fetch);
    return { ticket, recoveryCodes: made.map(({ code }) => code) };
}

/** Refuses a code that is not this clinic's, or that no longer works. Returns its device. */
export async function assertRecoveryCodeOf(clinic: string, current: Record<string, unknown>, origin: string, code: string,
    send?: typeof fetch): Promise<string> {
    const held = await openRecovery(code, await fetchRecovery(origin, await recoveryLocator(code), send));
    if (decodeTicket(held.ticket).clinic !== clinic) throw new Error('That recovery code is for another organisation');
    // The service drops an ended one, and this holds if it brought it back.
    if (!Object.prototype.hasOwnProperty.call(current, held.device)) throw new Error(REPLACED);
    return held.device;
}

/**
 * A recovery code works once: ends the one that was used. The last one stays,
 * since without it nothing would open the records once every device is lost.
 */
export async function endUsedRecovery(device: SealedDevice, used: string): Promise<void> {
    const left = recoveryDevices(device.devices.current);
    if (!left.includes(used) || left.length < 2) return;
    await device.removeRecovery(used);
    await device.run((records) => records.logAudit('RECOVERY_CODE_USED', 'users', null, null, 'A recovery code was used'));
}

/** Ends each used code, and returns those that could not be ended yet. */
export async function endUsedRecoveries(device: SealedDevice, used: string[]): Promise<string[]> {
    const left: string[] = [];
    for (const one of used) {
        await endUsedRecovery(device, one).catch((error) => {
            console.warn('[sealed] a used recovery code was not ended yet', error);
            left.push(one);
        });
    }
    return left;
}

export interface ReplaceRecoveryOptions {
    clinic: string;
    device: SealedDevice;
    journal: JournalClient;
    /** Keeps the new codes to be shown, before the old ones are ended. */
    keep: (codes: string[]) => Promise<void>;
}

/**
 * New recovery codes, for when the page is lost or has been seen. The old ones
 * are ended only once the new ones are filed, so there is always one that works.
 * What someone already copied with an old code stays readable to them; nothing
 * saved afterwards is.
 */
export async function replaceRecoveryCodes({ clinic, device, journal, keep }: ReplaceRecoveryOptions): Promise<void> {
    const old = recoveryDevices(device.devices.current);
    const added: string[] = [];
    try {
        const codes: string[] = [];
        for (let i = 0; i < RECOVERY_CODES; i++) {
            const keys = await newDeviceKeys(true);
            const holder = randomId(RECOVERY_DEVICE_PREFIX);
            const join = await device.addDevice(holder, keys.publicKeys);
            added.push(holder);
            const { code, locator, sealed } = await sealFor(holder, keys, encodeTicket({ clinic, ...join }));
            await journal.putRecovery(holder, locator, sealed);
            codes.push(code);
        }
        await keep(codes);
    } catch (error) {
        // Recovery devices whose codes nobody was shown are taken off again, if possible.
        await device.removeRecovery(...added).catch(() => undefined);
        throw error;
    }
    try {
        await device.removeRecovery(...old);
    } catch {
        throw new Error('The new codes are ready, but old ones still work. Replace them again when the connection is back.');
    }
}

export interface RecoverOptions {
    sqlite3: Sqlite3;
    origin: string;
    code: string;
    /** The device that is to have the records again. */
    device: { id: string; publicKeys: Uint8Array };
    fetch?: typeof fetch;
    onDownload?: SealedDeviceOptions['onDownload'];
}

/**
 * Approves a new device on the strength of a recovery code, and returns its join
 * code. The new device then ends the code with `endUsedRecoveries`. The other
 * devices stay approved; remove any that are lost.
 */
export async function recover(options: RecoverOptions): Promise<{ ticket: string; used: string }> {
    const { sqlite3, origin, code, device } = options;
    const held = await openRecovery(code, await fetchRecovery(origin, await recoveryLocator(code), options.fetch));
    const ticket = decodeTicket(held.ticket);
    const signingKey = await importSigningKey(held.signingKey);
    const acting = new SealedDevice({
        sqlite3, signingKey, boxKey: await importBoxKey(held.boxKey), clinic: ticket.clinic, device: held.device,
        keys: ticket.keys, devices: ticket.devices, former: ticket.former, seen: ticket.seen,
        journal: new JournalClient({ origin, clinic: ticket.clinic, device: held.device, signingKey, fetch: options.fetch }),
        store: new MemoryStore(), onDownload: options.onDownload
    });
    try {
        const report = await acting.open().catch((error) => {
            throw error instanceof JournalError && error.status === 403 ? new Error(REPLACED) : error;
        });
        if (report.offline) throw new Unreachable();
        const join = await acting.addDevice(device.id, device.publicKeys);
        return { ticket: encodeTicket({ clinic: ticket.clinic, ...join }), used: held.device };
    } finally {
        acting.close();
    }
}
