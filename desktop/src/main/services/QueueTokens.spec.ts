import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseService } from './DatabaseService';
import { TestDatabase } from '../testing/TestDatabase';
import { MIGRATIONS } from '../schema/migrations';
import { runWithContext } from '../../shared/request-context';

const DOCTOR = 11;
const DESK = 10;

describe('daily queue token numbers', () => {
    let db: TestDatabase;
    let service: DatabaseService;

    const setDay = (y: number, m: number, d: number, h = 10) => vi.setSystemTime(new Date(y, m - 1, d, h));
    const addPatient = (id: number, name: string) =>
        db.prepare('INSERT INTO patients (id, uuid, name, mobile) VALUES (?, ?, ?, ?)').run(id, `p-${id}`, name, `90000000${String(id).padStart(2, '0')}`);
    const queue = (patientId: number) => service.addToQueue(patientId, 1, DESK) as any;
    const book = (patientId: number, date: string, time: string) => {
        const id = Number((service.saveAppointment({ patient_id: patientId, date, time, reason: 'Review' }) as any).lastInsertRowid);
        service.transitionAppointment(id, 'confirmed', {}, DESK);
        return id;
    };
    const consult = (patientId: number, queueEntryId: number, ref: string) =>
        service.beginConsultation({ patientId, queueEntryId, startRequestId: ref }, DOCTOR) as any;
    const finish = (encounterId: number) =>
        service.completeConsultation({ encounterId, visit: { diagnosis: 'Seen' } }, DOCTOR);

    beforeEach(async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        setDay(2026, 12, 1);
        db = new TestDatabase();
        db.exec('PRAGMA foreign_keys = ON');
        service = new DatabaseService();
        service.setDb(db);
        await service.migrate({ skipBackup: true });
        db.prepare("INSERT INTO users (id, username, role, name, active) VALUES (?, 'desk', 'receptionist', 'Front Desk', 1)").run(DESK);
        db.prepare("INSERT INTO users (id, username, role, name, active) VALUES (?, 'doc', 'doctor', 'Dr Asha', 1)").run(DOCTOR);
        ['Meena', 'Ravi', 'Lakshmi', 'Karthik'].forEach((name, i) => addPatient(i + 1, name));
    });

    afterEach(() => {
        vi.useRealTimers();
        db.close();
    });

    it('numbers queue entries from 1 each day and starts again the next day', () => {
        expect([queue(1), queue(2), queue(3)].map((r) => r.tokenNo)).toEqual([1, 2, 3]);
        const firstDay = db.prepare('SELECT token_no, token_date FROM patient_queue ORDER BY id').all();
        expect(firstDay).toEqual([
            { token_no: 1, token_date: '2026-12-01' },
            { token_no: 2, token_date: '2026-12-01' },
            { token_no: 3, token_date: '2026-12-01' }
        ]);

        // Seen and gone; the next day begins at 1 again.
        db.exec("UPDATE patient_queue SET status = 'completed'");
        setDay(2026, 12, 2, 8);
        expect(queue(1).tokenNo).toBe(1);
        expect(queue(4).tokenNo).toBe(2);
    });

    it('never reuses a number after an entry leaves the queue', () => {
        const first = queue(1);
        queue(2);
        service.removeFromQueue(Number(first.lastInsertRowid), DESK);
        expect(queue(3).tokenNo).toBe(3);
    });

    it('lets a patient removed by mistake be queued again, with a new number', () => {
        const first = queue(1);
        service.removeFromQueue(Number(first.lastInsertRowid), DESK);
        expect(queue(1).tokenNo).toBe(2);
        expect(() => queue(1)).toThrow('Patient already in queue');
    });

    it('keeps a separate series per facility', () => {
        db.prepare("INSERT INTO facilities (id, code, name, kind) VALUES (2, 'ANN', 'Anna Nagar', 'clinic')").run();
        const at = <T>(facilityId: number, fn: () => T) => runWithContext({ userId: DESK, facilityId }, fn);
        expect(at(1, () => queue(1).tokenNo)).toBe(1);
        expect(at(2, () => queue(2).tokenNo)).toBe(1);
        expect(at(2, () => queue(3).tokenNo)).toBe(2);
        expect(at(1, () => queue(4).tokenNo)).toBe(2);
    });

    it('gives a confirmed appointment its token when it is checked in', () => {
        const later = book(1, '2026-12-01', '11:00');
        const earlier = book(2, '2026-12-01', '09:30');
        queue(3); // a walk-in arrives first

        const checked = service.checkInAppointment(later, DESK) as any;
        expect(checked.tokenNo).toBe(2);
        // A retry hands back the same token, not a new one.
        expect((service.checkInAppointment(later, DESK) as any).tokenNo).toBe(2);

        const day = service.getAppointments('2026-12-01') as any[];
        expect(day.map((a) => [a.time, a.token_no])).toEqual([['09:30', null], ['11:00', 2]]);
        expect((service.checkInAppointment(earlier, DESK) as any).tokenNo).toBe(3);
    });

    it('shows who is with the doctor, who is next, and what is done on the board', () => {
        const a = book(1, '2026-12-01', '09:00');
        const one = service.checkInAppointment(a, DESK) as any;
        const two = queue(2);
        const three = queue(3);

        let board = service.getQueueBoard() as any;
        expect(board.date).toBe('2026-12-01');
        expect(board.issued).toBe(3);
        expect(board.current).toEqual([]);
        expect(board.waiting.map((e: any) => e.tokenNo)).toEqual([1, 2, 3]);
        expect(board.waiting[0]).toMatchObject({ patientName: 'Meena', appointmentTime: '09:00' });

        const encounter = consult(1, one.queueEntryId, 'board-1');
        board = service.getQueueBoard();
        expect(board.current.map((e: any) => e.tokenNo)).toEqual([1]);
        expect(board.current[0]).toMatchObject({ doctorName: 'Dr Asha', status: 'in-consult' });
        expect(board.waiting.map((e: any) => e.tokenNo)).toEqual([2, 3]);

        // The doctor finishes: token 1 is done and token 2 is up next.
        finish(encounter.id);
        board = service.getQueueBoard();
        expect(board.current).toEqual([]);
        expect(board.completed.map((e: any) => e.tokenNo)).toEqual([1]);
        expect(board.completed[0].completedAt).toBeTruthy();
        expect(board.waiting[0].tokenNo).toBe(2);

        const next = consult(2, Number(two.lastInsertRowid), 'board-2');
        expect(service.getQueueBoard().current[0].tokenNo).toBe(2);
        finish(next.id);
        expect(service.getQueueBoard().completed.map((e: any) => e.tokenNo)).toEqual([1, 2]);
        expect(Number(three.lastInsertRowid)).toBeGreaterThan(0);
    });

    it('drops yesterday\'s finished tokens from the board but keeps anyone still waiting', () => {
        const done = queue(1);
        const waiting = queue(2);
        finish(consult(1, Number(done.lastInsertRowid), 'carry-1').id);

        setDay(2026, 12, 2, 9);
        const board = service.getQueueBoard() as any;
        expect(board.completed).toEqual([]);
        expect(board.issued).toBe(0);
        expect(board.waiting.map((e: any) => [e.tokenNo, e.tokenDate])).toEqual([[2, '2026-12-01']]);
        expect(Number(waiting.lastInsertRowid)).toBeGreaterThan(0);
        expect(queue(3).tokenNo).toBe(1);
    });

    it('lists completed consultations for the picked day in token order', () => {
        const booked = book(1, '2026-12-01', '10:15');
        const one = service.checkInAppointment(booked, DESK) as any;
        const two = queue(2);
        queue(3); // still waiting: not in history
        finish(consult(2, Number(two.lastInsertRowid), 'hist-2').id);
        finish(consult(1, one.queueEntryId, 'hist-1').id);

        const history = service.getQueueHistory('2026-12-01') as any;
        expect(history.date).toBe('2026-12-01');
        expect(history.issued).toBe(3);
        expect(history.completed.map((r: any) => [r.tokenNo, r.patientName, r.appointmentTime])).toEqual([
            [1, 'Meena', '10:15'],
            [2, 'Ravi', null]
        ]);
        expect(history.completed[0]).toMatchObject({ doctorName: 'Dr Asha', patientId: 1 });
        expect(history.completed[0].visitId).toBeGreaterThan(0);

        expect((service.getQueueHistory('2026-11-30') as any).completed).toEqual([]);
        expect(() => service.getQueueHistory('yesterday')).toThrow('Pick a date');
    });

    it('scopes history to the signed-in facility', () => {
        db.prepare("INSERT INTO facilities (id, code, name, kind) VALUES (2, 'ANN', 'Anna Nagar', 'clinic')").run();
        const entry = queue(1);
        finish(consult(1, Number(entry.lastInsertRowid), 'scope-1').id);
        const other = runWithContext({ userId: DESK, facilityId: 2 }, () => service.getQueueHistory('2026-12-01')) as any;
        expect(other.completed).toEqual([]);
        expect(other.issued).toBe(0);
    });

    it('numbers existing entries by arrival when the migration runs', () => {
        db.prepare("INSERT INTO patient_queue (patient_id, status, check_in_time, facility_id) VALUES (1, 'completed', '2026-11-30 04:00:00', 1)").run();
        db.prepare("INSERT INTO patient_queue (patient_id, status, check_in_time, facility_id) VALUES (2, 'completed', '2026-11-30 05:00:00', 1)").run();
        db.prepare("INSERT INTO patient_queue (patient_id, status, check_in_time, facility_id) VALUES (3, 'waiting', '2026-12-01 04:00:00', 1)").run();
        MIGRATIONS.find((m) => m.version === 57)!.up(db);
        const rows = db.prepare('SELECT patient_id, token_no FROM patient_queue ORDER BY id').all() as any[];
        const day = (utc: string) => db.prepare(`SELECT date(?, 'localtime') AS d`).get(utc).d;
        expect(rows.map((r) => r.token_no)).toEqual(
            day('2026-11-30 04:00:00') === day('2026-11-30 05:00:00') ? [1, 2, 1] : [1, 1, 1]);
        // Running it again changes nothing.
        MIGRATIONS.find((m) => m.version === 57)!.up(db);
        expect((db.prepare('SELECT token_no FROM patient_queue ORDER BY id').all() as any[]).map((r) => r.token_no))
            .toEqual(rows.map((r) => r.token_no));
    });

    it('lets every built-in role read the board and the history', () => {
        const roles = db.prepare('SELECT name, permissions FROM roles').all() as any[];
        for (const name of ['doctor', 'receptionist', 'nurse', 'admin']) {
            const role = roles.find((r) => r.name === name);
            if (!role) continue;
            expect(JSON.parse(role.permissions)).toEqual(expect.arrayContaining(['getQueueBoard', 'getQueueHistory']));
        }
    });
});
