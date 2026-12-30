/**
 * A clinic of made-up records in a journal, with its devices' keys. For specs
 * and for the check on real phones. Never for real patient data: it makes the
 * devices' signing keys itself, which a real device does for itself.
 */
import { DatabaseService } from '../../main/services/DatabaseService';
import { runWithContext } from '../../shared/request-context';
import { compress, hex } from '../../shared/sealed/bytes';
import { NO_ENTRY, seal } from '../../shared/sealed/envelope';
import type { Position } from '../../shared/sealed/history';
import { importClinicKey } from '../../shared/sealed/ticket';
import type { JournalStore } from '../../server/sealed-journal/store';
import { BrowserDatabase } from '../engine/database';
import type { Sqlite3 } from '../engine/load-sqlite';
import { importBoxKey, importSigningKey, newDeviceKeys } from '../device/device-keys';
import { JournalClient } from '../device/journal-client';
import type { DeviceStore } from '../device/local-store';
import { SealedDevice, type SealedDeviceOptions } from '../device/sealed-device';

export interface MadeUpClinic {
    id: string;
    key: Uint8Array;
    devices: Record<string, Uint8Array>;
    /** Each device's signing key, PKCS#8. */
    signingKeys: Record<string, Uint8Array>;
    /** Each device's key for receiving a new clinic key, PKCS#8. */
    boxKeys: Record<string, Uint8Array>;
    seen: Position;
    counts: { patients: number; visits: number; databaseBytes: number };
}

export interface MadeUpOptions {
    devices: string[];
    patients: number;
    visits: number;
}

const FIRST = ['Anitha', 'Arun', 'Bhavani', 'Dinesh', 'Farida', 'Ganesh', 'Hari', 'Indira', 'Joseph', 'Kavitha', 'Karthik', 'Lakshmi',
    'Mohamed', 'Meena', 'Nisha', 'Prakash', 'Priya', 'Rajesh', 'Revathi', 'Selvam', 'Suresh', 'Vani', 'Vijay', 'Yasmin'];
const LAST = ['Kumar', 'Raman', 'Devi', 'Murugan', 'Begum', 'Raja', 'Sundaram', 'Krishnan', 'Pillai', 'Nathan', 'Babu', 'Selvi'];
const TOWNS = ['Madurai', 'Trichy', 'Salem', 'Erode', 'Vellore', 'Tanjore', 'Karur', 'Dindigul'];
const CASES = [
    ['Fever and body ache for 2 days', 'Viral fever', 'Paracetamol 500 mg'],
    ['Cough and cold', 'Upper respiratory infection', 'Cetirizine 10 mg'],
    ['Follow-up, sugar review', 'Type 2 diabetes mellitus', 'Metformin 500 mg'],
    ['Headache, BP check', 'Hypertension', 'Amlodipine 5 mg'],
    ['Knee pain on walking', 'Osteoarthritis', 'Aceclofenac 100 mg']
];

/** The same records on every run. Passwords are not set: nobody signs in here. */
function fill(db: BrowserDatabase, records: DatabaseService, patients: number, visits: number) {
    let state = 42;
    const random = () => ((state = (state * 48271) % 2147483647) / 2147483647);
    const pick = <T>(list: T[]) => list[Math.floor(random() * list.length)];
    const between = (low: number, high: number) => Math.floor(low + random() * (high - low + 1));

    const staff = Object.fromEntries([['doctor', 'Dr. Test Doctor'], ['nurse', 'Test Nurse'], ['receptionist', 'Test Reception']].map(([role, name]) => {
        const added = db.prepare(`INSERT INTO users (username, password, role, name, password_reset_required)
            VALUES (?, 'no sign-in', ?, ?, 0)`).run(`made-up-${role}`, role, name);
        if (role === 'doctor') db.prepare("UPDATE users SET license_number = 'TEST-REG-1' WHERE id = ?").run(added.lastInsertRowid);
        db.prepare('INSERT OR REPLACE INTO user_facility_roles (user_id, facility_id, role) VALUES (?, 1, ?)').run(added.lastInsertRowid, role);
        return [role, added.lastInsertRowid];
    }));
    records.saveSettings({ clinic_name: 'Made-up Clinic', doctor_name: 'Dr. Test Doctor', consultation_fee: 300 });

    const perDay = Math.max(1, Math.ceil(visits / 600));
    const line = (medicine: string) => ({
        medicine, form: 'Tab', route: 'Oral', dosage: '1 tablet', frequency: pick(['1-0-1', '1-1-1', '0-0-1', '1-0-0']),
        duration: pick(['3 days', '5 days', '7 days', '30 days']), instruction: 'After food'
    });
    db.transaction(() => {
        const ids: number[] = [];
        for (let i = 0; i < patients; i++) {
            const saved: any = records.savePatient({
                name: `${pick(FIRST)} ${pick(LAST)}`, age: between(1, 85), gender: pick(['Male', 'Female']),
                mobile: `90000${String(i).padStart(5, '0')}`, address: `${between(1, 90)} Test Street, ${pick(TOWNS)}`,
                blood_group: pick(['A+', 'B+', 'O+', 'AB+', 'O-'])
            });
            ids.push(Number(saved.lastInsertRowid ?? saved.id));
        }
        for (let i = 0; i < visits; i++) {
            const patientId = i < ids.length ? ids[i] : pick(ids);
            const [symptoms, diagnosis, medicine] = pick(CASES);
            const queued: any = records.addToQueue(patientId, { priority: 1, triage_notes: 'Walk-in' }, staff['receptionist']);
            const queueEntryId = Number(queued.lastInsertRowid ?? queued.id);
            records.saveVitals({
                patient_id: patientId, systolic_bp: between(105, 150), diastolic_bp: between(65, 95), pulse: between(64, 100),
                spo2: between(95, 99), temperature: 97 + between(0, 30) / 10, weight: between(40, 90), height: between(145, 180)
            }, staff['nurse']);
            const visit: any = records.beginConsultation({ patientId, queueEntryId, startRequestId: `seed-${i}` }, staff['doctor']);
            records.completeConsultation({
                encounterId: visit.id,
                visit: {
                    symptoms, diagnosis, examination_notes: 'Alert. Chest clear. Abdomen soft, not tender. Advised rest and fluids.',
                    prescription: [line(medicine), line('Vitamin B complex')]
                }
            }, staff['doctor']);
            records.createInvoice({ visitId: visit.id }, staff['receptionist']);
            // Spread over two years, newest last.
            const when = `datetime('now', '-${Math.floor((visits - 1 - i) / perDay) + 1} days')`;
            db.prepare(`UPDATE visits SET date = ${when}, started_at = ${when}, completed_at = ${when}, updated_at = ${when} WHERE id = ?`).run(visit.id);
            db.prepare(`UPDATE patient_queue SET check_in_time = ${when}, token_date = date(${when}), token_no = ? WHERE id = ?`).run((i % perDay) + 1, queueEntryId);
            db.prepare(`UPDATE vitals SET timestamp = ${when} WHERE visit_id = ?`).run(visit.id);
        }
    })();
}

/** New keys for a device, written out. A real one keeps its private keys to itself. */
export async function madeUpDevice() {
    const made = await newDeviceKeys(true);
    const exported = async (key: CryptoKey) => new Uint8Array(await globalThis.crypto.subtle.exportKey('pkcs8', key));
    return {
        publicKeys: made.publicKeys, signing: made.signingKey,
        signingKey: await exported(made.signingKey), boxKey: await exported(made.boxKey)
    };
}

export async function madeUpClinic(sqlite3: Sqlite3, store: JournalStore, options: MadeUpOptions): Promise<MadeUpClinic> {
    const { subtle } = globalThis.crypto;
    const devices: Record<string, Uint8Array> = {};
    const signingKeys: Record<string, Uint8Array> = {};
    const boxKeys: Record<string, Uint8Array> = {};
    let first!: CryptoKey;
    for (const id of options.devices) {
        const made = await madeUpDevice();
        first ??= made.signing;
        devices[id] = made.publicKeys;
        signingKeys[id] = made.signingKey;
        boxKeys[id] = made.boxKey;
    }

    const db = new BrowserDatabase(sqlite3);
    const records = new DatabaseService();
    records.setDb(db);
    await records.migrate({ skipBackup: true });
    runWithContext({ userId: 0, facilityId: 1 }, () => fill(db, records, options.patients, options.visits));
    const bytes = db.file.bytes().slice();
    db.close();

    const id = `made-up-${hex(globalThis.crypto.getRandomValues(new Uint8Array(4)))}`;
    const key = globalThis.crypto.getRandomValues(new Uint8Array(32));
    await store.createClinic(id, devices);
    const header = { v: 1 as const, c: id, k: 'snapshot' as const, n: 0, p: NO_ENTRY, d: options.devices[0], e: 0, size: bytes.length };
    await store.addSnapshot(id, 0, await seal(await importClinicKey(key), first, header, await compress(bytes)));
    return {
        id, key, devices, signingKeys, boxKeys, seen: { n: 0, head: NO_ENTRY },
        counts: { patients: options.patients, visits: options.visits, databaseBytes: bytes.length }
    };
}

export interface AddDeviceOptions {
    origin: string;
    store: DeviceStore;
    seen: Position;
    fetch?: typeof fetch;
    snapshotEvery?: number;
    jumpAfter?: number;
    onAlarm?: (message: string) => void;
    onDownload?: SealedDeviceOptions['onDownload'];
    offline?: boolean;
    rejoinEvery?: number;
    /** From a join code made after the clinic's devices changed. */
    keys?: Uint8Array[];
    devices?: Record<string, Uint8Array>;
    former?: Record<string, Uint8Array>;
}

/** One of the clinic's devices, not yet opened. */
export async function addDevice(sqlite3: Sqlite3, clinic: MadeUpClinic, device: string, options: AddDeviceOptions) {
    const signingKey = await importSigningKey(clinic.signingKeys[device]);
    const boxKey = await importBoxKey(clinic.boxKeys[device]);
    return new SealedDevice({
        sqlite3, clinic: clinic.id, device, signingKey, boxKey,
        keys: options.keys ?? [clinic.key], devices: options.devices ?? clinic.devices, former: options.former,
        journal: new JournalClient({ origin: options.origin, clinic: clinic.id, device, signingKey, fetch: options.fetch }),
        store: options.store, seen: options.seen,
        snapshotEvery: options.snapshotEvery, jumpAfter: options.jumpAfter, onAlarm: options.onAlarm, onDownload: options.onDownload,
        offline: options.offline, rejoinEvery: options.rejoinEvery
    });
}
