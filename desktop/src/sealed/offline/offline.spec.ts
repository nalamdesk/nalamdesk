import { describe, expect, it, beforeAll, vi } from 'vitest';
import { DatabaseService } from '../../main/services/DatabaseService';
import { BrowserDatabase } from '../engine/database';
import { loadSqlite, type Sqlite3 } from '../engine/load-sqlite';
import { Ids, USED_UP } from './ids';
import { join } from './join';

vi.spyOn(console, 'log').mockImplementation(() => undefined);

let sqlite3: Sqlite3;
let start: Uint8Array;
let doctor: number;

/** One device's copy of the records. */
class Device {
    readonly records = new DatabaseService();
    readonly ids: Ids;
    readonly waiting: Uint8Array[] = [];

    constructor(readonly db: BrowserDatabase, readonly id: string) {
        this.records.setDb(db);
        this.ids = new Ids(db, id);
    }

    /** A save made with the service. */
    async together<T>(work: (records: DatabaseService) => T): Promise<T> {
        this.records.series = { device: this.ids.number()!, apart: false };
        return this.ids.run(false, () => work(this.records));
    }

    /** A save made without it: kept to be joined later. */
    async apart<T>(work: (records: DatabaseService) => T): Promise<T> {
        this.records.series = { device: this.ids.number()!, apart: true };
        const { value, changeset } = this.db.changedRows(() => this.ids.run(true, () => work(this.records)));
        const done = await value;
        this.waiting.push(changeset);
        return done;
    }
}

const rows = (device: Device, sql: string) => device.db.prepare(sql).all() as any[];
const patient = (name: string, mobile = '9000000000') => (records: DatabaseService) =>
    Number((records.savePatient({ name, mobile, age: 30, gender: 'Female' }) as any).lastInsertRowid);

beforeAll(async () => {
    sqlite3 = await loadSqlite();
    const db = new BrowserDatabase(sqlite3);
    const records = new DatabaseService();
    records.setDb(db);
    await records.migrate({ skipBackup: true });
    db.prepare(`INSERT INTO users (username, password, role, name, license_number, password_reset_required)
        VALUES ('doc', 'x', 'doctor', 'Dr. Test', 'TEST-1', 0)`).run();
    doctor = Number((db.prepare(`SELECT id FROM users WHERE username = 'doc'`).get() as any).id);
    db.prepare('INSERT OR REPLACE INTO user_facility_roles (user_id, facility_id, role) VALUES (?, 1, ?)').run(doctor, 'doctor');
    records.savePatient({ name: 'Already Here', mobile: '9111111111', age: 50, gender: 'Male' });
    start = db.file.bytes().slice();
});

/**
 * A desk and a doctor's device that have each reserved numbers and then hold
 * the same records. Only the desk reaches the service after that.
 */
async function pair() {
    const first = new Device(new BrowserDatabase(sqlite3, { bytes: start }), 'laptop-a');
    first.ids.reserve();
    const second = new Device(first.db, 'phone-b');
    second.ids.reserve();
    const desk = new Device(new BrowserDatabase(sqlite3, { bytes: first.db.file.bytes().slice() }), 'laptop-a');
    const room = new Device(new BrowserDatabase(sqlite3, { bytes: first.db.file.bytes().slice() }), 'phone-b');
    return { desk, room };
}

const joinAll = (into: Device, from: Device) => from.waiting.map((changeset) => join(into.db, changeset));

async function visit(run: <T>(work: (records: DatabaseService) => T) => Promise<T>, patientId: number, ref: string) {
    await run((records) => records.addToQueue(patientId));
    const entry = await run((records) => Number(((records as any).db.prepare(
        'SELECT id FROM patient_queue WHERE patient_id = ? ORDER BY id DESC').get(patientId)).id));
    const encounter: any = await run((records) => records.beginConsultation({ patientId, queueEntryId: entry, startRequestId: ref }, doctor));
    await run((records) => records.completeConsultation({ encounterId: encounter.id, visit: { diagnosis: `Fever ${ref}`, amount_paid: 0 } }, doctor));
    const bill: any = await run((records) => records.createInvoice({ visitId: encounter.id, consultationFee: 300 }, doctor));
    await run((records) => records.recordPayment({ invoiceId: bill.id, amount: 300 }, doctor));
}

describe('saving apart and joining', () => {
    it('gives each device its own numbers', async () => {
        const { desk, room } = await pair();
        expect([desk.ids.number(), room.ids.number()]).toEqual([1, 2]);
    });

    it('joins a day of both devices without clashes or repeats', async () => {
        const { desk, room } = await pair();
        const atDesk = async (name: string) => visit((work) => desk.together(work), await desk.together(patient(name)), name);
        const inRoom = async (name: string) => visit((work) => room.apart(work), await room.apart(patient(name)), name);
        await atDesk('Desk One');
        await inRoom('Room One');
        await atDesk('Desk Two');
        await inRoom('Room Two');

        expect(joinAll(desk, room).filter(Boolean)).toEqual([]);

        expect(rows(desk, 'SELECT name FROM patients ORDER BY name').map((row) => row.name))
            .toEqual(['Already Here', 'Desk One', 'Desk Two', 'Room One', 'Room Two']);
        expect(rows(desk, 'SELECT token_no FROM patient_queue ORDER BY token_no').map((row) => row.token_no)).toEqual([1, 2, 2001, 2002]);
        expect(rows(desk, 'SELECT number FROM invoices ORDER BY number').map((row) => row.number))
            .toEqual(['INV-100001', 'INV-100002', 'INV-D2-000001', 'INV-D2-000002']);
        expect(rows(desk, 'SELECT receipt_no FROM payments ORDER BY receipt_no').map((row) => row.receipt_no))
            .toEqual(['RCP-100001', 'RCP-100002', 'RCP-D2-000001', 'RCP-D2-000002']);
        const year = new Date().getFullYear();
        expect(rows(desk, 'SELECT care_context_ref AS ref FROM visits ORDER BY ref').map((row) => row.ref))
            .toEqual([`OP-${year}-0001`, `OP-${year}-0002`, `OP-${year}-D2-0001`, `OP-${year}-D2-0002`]);
        expect(rows(desk, 'PRAGMA foreign_key_check')).toEqual([]);
        expect(rows(desk, 'PRAGMA integrity_check')).toEqual([{ integrity_check: 'ok' }]);
        // Each patient's visit is still that patient's.
        expect(rows(desk, `SELECT p.name, v.diagnosis, i.total FROM visits v JOIN patients p ON p.id = v.patient_id
            JOIN invoices i ON i.visit_id = v.id ORDER BY p.name`).map((row) => `${row.name}:${row.diagnosis}:${row.total}`))
            .toEqual(['Desk One', 'Desk Two', 'Room One', 'Room Two'].map((name) => `${name}:Fever ${name}:300`));
        // Saving with the service carries on past both.
        await desk.together(patient('After'));
        expect(rows(desk, 'PRAGMA integrity_check')).toEqual([{ integrity_check: 'ok' }]);
    });

    it('merges changes to different details of one record', async () => {
        const { desk, room } = await pair();
        await room.apart((records) => records.savePatient({ ...(records.getPatientById(1) as any), mobile: '9222222222' }));
        await desk.together((records) => records.savePatient({ ...(records.getPatientById(1) as any), address: '1 Test Street' }));
        expect(joinAll(desk, room)).toEqual([null]);
        expect(rows(desk, 'SELECT mobile, address FROM patients WHERE id = 1')).toEqual([{ mobile: '9222222222', address: '1 Test Street' }]);
    });

    it('keeps what is there when both changed the same detail, and takes none of that save', async () => {
        const { desk, room } = await pair();
        await room.apart((records) => records.savePatient({ ...(records.getPatientById(1) as any), mobile: '9222222222' }));
        await desk.together((records) => records.savePatient({ ...(records.getPatientById(1) as any), mobile: '9333333333' }));
        const audits = rows(desk, 'SELECT count(*) AS n FROM audit_logs')[0].n;
        expect(joinAll(desk, room)).toEqual([{ table: 'patients', reason: 'data' }]);
        expect(rows(desk, 'SELECT mobile FROM patients WHERE id = 1')).toEqual([{ mobile: '9333333333' }]);
        expect(rows(desk, 'SELECT count(*) AS n FROM audit_logs')[0].n).toBe(audits);
    });

    it('refuses a second open consultation for one patient, and what followed from it', async () => {
        const { desk, room } = await pair();
        const begin = async (run: <T>(work: (records: DatabaseService) => T) => Promise<T>, ref: string) => {
            await run((records) => records.addToQueue(1));
            const entry = await run((records) => Number(((records as any).db.prepare(
                'SELECT id FROM patient_queue WHERE patient_id = 1 ORDER BY id DESC').get()).id));
            return await run((records) => records.beginConsultation({ patientId: 1, queueEntryId: entry, startRequestId: ref }, doctor)) as any;
        };
        await begin((work) => desk.together(work), 'desk');
        const encounter = await begin((work) => room.apart(work), 'room');
        await room.apart((records) => records.completeConsultation({ encounterId: encounter.id, visit: { diagnosis: 'Seen apart' } }, doctor));
        const joined = joinAll(desk, room);
        // The queue entry is the doctor's own and goes in; the consultation and its end do not.
        expect(joined[0]).toBeNull();
        expect(joined.slice(1).filter(Boolean).length).toBeGreaterThanOrEqual(2);
        expect(rows(desk, `SELECT count(*) AS n FROM visits`)).toEqual([{ n: 1 }]);
        expect(rows(desk, 'PRAGMA foreign_key_check')).toEqual([]);
    });

    it('stops once a block is used up', async () => {
        const { room } = await pair();
        room.db.prepare(`UPDATE sealed_block SET last = next WHERE device = 'phone-b' AND table_name = 'patients'`).run();
        await room.apart(patient('Last'));
        await expect(room.apart(patient('One more'))).rejects.toThrow(USED_UP);
    });

    it('reserves again only when a block runs low', async () => {
        const { desk } = await pair();
        expect(desk.ids.due()).toBe(false);
        desk.db.prepare(`UPDATE sealed_block SET next = last - 10 WHERE device = 'laptop-a' AND table_name = 'patients'`).run();
        expect(desk.ids.due()).toBe(true);
        desk.ids.reserve();
        expect(desk.ids.due()).toBe(false);
    });
});
