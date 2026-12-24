/**
 * Starting a clinic, and getting back into one with its recovery code. Both
 * happen wholly on the device: the service is sent public keys, a sealed empty
 * database and a sealed recovery, none of which it can open.
 */
import { DatabaseService } from '../../main/services/DatabaseService';
import { compress, hex, toBase64Url } from '../../shared/sealed/bytes';
import { NO_ENTRY, seal } from '../../shared/sealed/envelope';
import { CLINIC_KEY_BYTES } from '../../shared/sealed/keys';
import { newRecoveryCode, openRecovery, RECOVERY_DEVICE_PREFIX, recoveryLocator, sealRecovery } from '../../shared/sealed/recovery';
import { decodeTicket, encodeTicket, importClinicKey } from '../../shared/sealed/ticket';
import { BrowserDatabase } from '../engine/database';
import type { Sqlite3 } from '../engine/load-sqlite';
import { importBoxKey, importSigningKey, newDeviceKeys } from './device-keys';
import { openExport } from './export-file';
import { fetchRecovery, JournalClient, sendSignUp, Unreachable } from './journal-client';
import { MemoryStore } from './local-store';
import { SealedDevice } from './sealed-device';
import { assertPassword } from './staff';

const randomId = (prefix: string) => prefix + hex(globalThis.crypto.getRandomValues(new Uint8Array(8)));

/** The first account: the one that can then add the rest. */
export interface FirstAdmin {
    name: string;
    username: string;
    password: string;
}

/** The records of a clinic that has seen nobody yet, with its administrator. */
async function emptyRecords(sqlite3: Sqlite3, admin: FirstAdmin): Promise<Uint8Array> {
    const db = new BrowserDatabase(sqlite3);
    try {
        const records = new DatabaseService();
        records.setDb(db);
        await records.migrate({ skipBackup: true });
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
}

export interface SignedUp {
    /** What this device opens the clinic with. */
    ticket: string;
    /** To be written down and kept away from the devices. Shown this once. */
    recoveryCode: string;
}

/** A clinic that has seen nobody yet. */
export async function signUp(options: SignUpOptions): Promise<SignedUp> {
    const { sqlite3, admin } = options;
    if (!admin.name.trim() || !admin.username.trim()) throw new Error('Give the administrator a name and a username');
    assertPassword('admin', admin.password);
    return startClinic(options, await emptyRecords(sqlite3, admin));
}

export interface RestoreOptions extends NewClinic {
    /** An export file, and the password it was made with. */
    file: Uint8Array;
    password: string;
}

/**
 * A clinic that starts out with the records in an export file. It is a new one:
 * new keys and a new recovery code, and the staff accounts that the file holds.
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
    const recovery = await newDeviceKeys(true);
    const recoveryDevice = randomId(RECOVERY_DEVICE_PREFIX);
    const devices = { [device.id]: device.publicKeys, [recoveryDevice]: recovery.publicKeys };
    const ticket = encodeTicket({ clinic, keys: [key], devices, seen: { n: 0, head: NO_ENTRY } });

    const header = { v: 1 as const, c: clinic, k: 'snapshot' as const, n: 0, p: NO_ENTRY, d: device.id, e: 0, size: bytes.length };
    const snapshot = await seal(await importClinicKey(key), device.signingKey, header, await compress(bytes));

    const recoveryCode = await newRecoveryCode();
    const exported = async (privateKey: CryptoKey) => new Uint8Array(await globalThis.crypto.subtle.exportKey('pkcs8', privateKey));
    const sealed = await sealRecovery(recoveryCode, {
        ticket, device: recoveryDevice, signingKey: await exported(recovery.signingKey), boxKey: await exported(recovery.boxKey)
    });

    await sendSignUp(origin, invite, {
        clinic,
        devices: Object.fromEntries(Object.entries(devices).map(([id, publicKeys]) => [id, toBase64Url(publicKeys)])),
        snapshot: toBase64Url(snapshot),
        recovery: { locator: await recoveryLocator(recoveryCode), sealed: toBase64Url(sealed) }
    }, options.fetch);
    return { ticket, recoveryCode };
}

/** Refuses a code that is not this clinic's. */
export async function assertRecoveryCodeOf(clinic: string, origin: string, code: string, send?: typeof fetch): Promise<void> {
    const held = await openRecovery(code, await fetchRecovery(origin, await recoveryLocator(code), send));
    if (decodeTicket(held.ticket).clinic !== clinic) throw new Error('That recovery code is for another clinic');
}

export interface RecoverOptions {
    sqlite3: Sqlite3;
    origin: string;
    code: string;
    /** The device that is to have the records again. */
    device: { id: string; publicKeys: Uint8Array };
    fetch?: typeof fetch;
}

/**
 * Approves a new device on the strength of the recovery code, and returns its
 * join code. The other devices stay approved; remove any that are lost.
 */
export async function recover(options: RecoverOptions): Promise<string> {
    const { sqlite3, origin, code, device } = options;
    const held = await openRecovery(code, await fetchRecovery(origin, await recoveryLocator(code), options.fetch));
    const ticket = decodeTicket(held.ticket);
    const signingKey = await importSigningKey(held.signingKey);
    const acting = new SealedDevice({
        sqlite3, signingKey, boxKey: await importBoxKey(held.boxKey), clinic: ticket.clinic, device: held.device,
        keys: ticket.keys, devices: ticket.devices, former: ticket.former, seen: ticket.seen,
        journal: new JournalClient({ origin, clinic: ticket.clinic, device: held.device, signingKey, fetch: options.fetch }),
        store: new MemoryStore()
    });
    try {
        if ((await acting.open()).offline) throw new Unreachable();
        const join = await acting.addDevice(device.id, device.publicKeys);
        return encodeTicket({ clinic: ticket.clinic, ...join });
    } finally {
        acting.close();
    }
}
