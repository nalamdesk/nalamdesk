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

export interface SignUpOptions {
    sqlite3: Sqlite3;
    /** The service, for example `https://records.example.in`. */
    origin: string;
    invite: string;
    /** This device, which becomes the clinic's first. */
    device: { id: string; publicKeys: Uint8Array; signingKey: CryptoKey };
    admin: FirstAdmin;
    fetch?: typeof fetch;
}

export interface SignedUp {
    /** What this device opens the clinic with. */
    ticket: string;
    /** To be written down and kept away from the devices. Shown this once. */
    recoveryCode: string;
}

export async function signUp(options: SignUpOptions): Promise<SignedUp> {
    const { sqlite3, origin, invite, device, admin } = options;
    if (!admin.name.trim() || !admin.username.trim()) throw new Error('Give the administrator a name and a username');
    assertPassword('admin', admin.password);
    const clinic = randomId('clinic-');
    const key = globalThis.crypto.getRandomValues(new Uint8Array(CLINIC_KEY_BYTES));
    const recovery = await newDeviceKeys(true);
    const recoveryDevice = randomId(RECOVERY_DEVICE_PREFIX);
    const devices = { [device.id]: device.publicKeys, [recoveryDevice]: recovery.publicKeys };
    const ticket = encodeTicket({ clinic, keys: [key], devices, seen: { n: 0, head: NO_ENTRY } });

    const bytes = await emptyRecords(sqlite3, admin);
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
