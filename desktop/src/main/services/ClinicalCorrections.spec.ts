import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseService } from './DatabaseService';

const { DatabaseSync } = require('node:sqlite');

class TestDatabase {
    private readonly sqlite = new DatabaseSync(':memory:');
    readonly name = ':memory:';

    exec(sql: string) { return this.sqlite.exec(sql); }
    prepare(sql: string) { return this.sqlite.prepare(sql); }
    close() { return this.sqlite.close(); }
    pragma(sql: string, options?: { simple?: boolean }) {
        const assignment = sql.match(/^user_version\s*=\s*(\d+)$/);
        if (assignment) {
            this.sqlite.exec(`PRAGMA user_version = ${assignment[1]}`);
            return;
        }
        const row = this.sqlite.prepare(`PRAGMA ${sql}`).get() as any;
        return options?.simple ? row?.user_version : row;
    }
    transaction<T extends (...args: any[]) => any>(operation: T): T & { immediate: T } {
        const run = ((...args: any[]) => {
            this.sqlite.exec('BEGIN IMMEDIATE');
            try {
                const value = operation(...args);
                this.sqlite.exec('COMMIT');
                return value;
            } catch (error) {
                this.sqlite.exec('ROLLBACK');
                throw error;
            }
        }) as T & { immediate: T };
        run.immediate = run;
        return run;
    }
}

describe('Vitals, lab results and visit corrections', () => {
    let db: any;
    let service: DatabaseService;
    let requests = 0;

    beforeEach(async () => {
        db = new TestDatabase();
        db.exec('PRAGMA foreign_keys = ON');
        service = new DatabaseService();
        service.setDb(db);
        await service.migrate();
        db.prepare("INSERT INTO users (id, username, role, name, active, license_number) VALUES (10, 'doctor', 'doctor', 'Dr House', 1, 'L1')").run();
        db.prepare("INSERT INTO patients (id, uuid, name) VALUES (1, 'p-1', 'Alice Johnson')").run();
    });

    afterEach(() => db.close());

    const queuePatient = () => Number(db.prepare("INSERT INTO patient_queue (patient_id, priority, status) VALUES (1, 1, 'waiting')")
        .run().lastInsertRowid);
    const start = (queueEntryId = queuePatient()) =>
        service.beginConsultation({ patientId: 1, queueEntryId, startRequestId: `r${requests++}` }, 10);
    const finish = (visit: any = {}) => {
        const encounter = start();
        service.completeConsultation({ encounterId: encounter.id, visit: { prescription: [], ...visit } }, 10);
        return Number(encounter.id);
    };
    const line = (dosage: string, duration: string, medicine = 'Amlodipine') =>
        ({ medicine, dosage, duration, form: 'Tab', route: 'Oral', frequency: '1-0-0' });
    const medications = () => db.prepare('SELECT medicine_name, dosage, status FROM patient_medications ORDER BY id').all();

    it('keeps a second reading that differs only in oxygen saturation', () => {
        const queue_entry_id = queuePatient();
        const first = service.saveVitals({ patient_id: 1, queue_entry_id, spo2: 98 }, 10);
        const second = service.saveVitals({ patient_id: 1, queue_entry_id, spo2: 85 }, 10);
        expect(second.id).not.toBe(first.id);
        expect(service.saveVitals({ patient_id: 1, queue_entry_id, spo2: 85 }, 10).id).toBe(second.id);
    });

    it('never goes back to a corrected reading, even when the correction carries an earlier time', () => {
        const queue_entry_id = queuePatient();
        const first = service.saveVitals({ patient_id: 1, queue_entry_id, pulse: 180, effective_time: '2026-11-01T10:05:30.000Z' }, 10);
        service.saveVitals({ patient_id: 1, queue_entry_id, pulse: 80, replaces_id: first.id, effective_time: '2026-11-01T10:05:00.000Z' }, 10);
        expect(service.getVitals(1).pulse).toBe(80);
    });

    it('takes a mistaken visit\'s vitals and tests off the chart', () => {
        const encounter = start();
        service.saveVitals({ patient_id: 1, visit_id: encounter.id, systolic_bp: 180, diastolic_bp: 110 }, 10);
        service.completeConsultation({ encounterId: encounter.id, visit: { prescription: [], investigations: [{ code: 'CBC', name: 'CBC' }] } }, 10);
        const order = service.getLabOrders(1)[0];

        service.markVisitEnteredInError(encounter.id, 'wrong patient', 10);

        expect(service.getVitals(1)).toBeNull();
        expect(service.getLabOrders(1)).toEqual([]);
        expect(() => service.saveLabResults({ orderId: order.id, values: [{ analyte_code: 'HB', analyte_name: 'Hb', value: '9' }] }, 10))
            .toThrow('entered-in-error');
    });

    it.each([['15,000', 15000, 'H'], ['1,50,000', 150000, 'H'], ['1,500', 1500, 'L']])('reads %s as a number and flags it', (typed, value, flag) => {
        finish({ investigations: [{ code: 'CBC', name: 'CBC' }] });
        const order = service.getLabOrders(1)[0];
        const saved = service.saveLabResults({ orderId: order.id, values: [
            { analyte_code: 'TLC', analyte_name: 'Total leucocyte count', value: typed, ref_low: 4000, ref_high: 11000 }
        ] }, 10);
        expect(saved.results[0]).toMatchObject({ value_num: value, flag });
    });

    it('does not let an old prescription\'s correction replace the current medicine', () => {
        const old = finish({ prescription: [line('5mg', '5 days')] });
        db.prepare("UPDATE visits SET date = datetime('now', '-90 days') WHERE id = ?").run(old);
        db.prepare("UPDATE patient_medications SET status = 'completed'").run();
        finish({ prescription: [line('10mg', 'until review')] });

        service.saveVisit({ id: old, prescription: [line('2.5mg', '5 days')], prescription_change_reason: 'typo' }, 10);

        expect(medications().filter((m: any) => m.status === 'active'))
            .toEqual([{ medicine_name: 'Amlodipine', dosage: '10mg', status: 'active' }]);
    });

    it('does not bring back a finished course when an old prescription is corrected', () => {
        const old = finish({ prescription: [line('5mg', '5 days')] });
        db.prepare("UPDATE visits SET date = datetime('now', '-90 days') WHERE id = ?").run(old);
        db.prepare("UPDATE patient_medications SET status = 'completed'").run();

        service.saveVisit({ id: old, prescription: [line('5mg', '5 days'), line('650mg', '3 days', 'Paracetamol')],
            prescription_change_reason: 'left off the record' }, 10);

        expect(medications().filter((m: any) => m.status === 'active')).toEqual([]);
    });

    it('still updates the current medicine when today\'s prescription is corrected', () => {
        const visit = finish({ prescription: [line('5mg', '30 days')] });
        service.saveVisit({ id: visit, prescription: [line('10mg', '30 days')], prescription_change_reason: 'dose' }, 10);
        expect(medications().filter((m: any) => m.status === 'active'))
            .toEqual([{ medicine_name: 'Amlodipine', dosage: '10mg', status: 'active' }]);
    });

    it('records which fields of a finished visit were changed, without their text', () => {
        const visit = finish({ diagnosis: 'Fever', symptoms: 'cough' });
        service.saveVisit({ id: visit, diagnosis: 'Dengue', symptoms: 'cough' }, 10);
        const rows = db.prepare("SELECT details FROM audit_logs WHERE action = 'VISIT_CORRECT'").all() as any[];
        expect(rows.map((r) => r.details)).toEqual(['Changed on a finished visit: diagnosis']);
    });

    it('takes wrong lab values off the chart, keeps them on record and reopens the test', () => {
        db.prepare("INSERT INTO patients (id, uuid, name) VALUES (2, 'p-2', 'Bala')").run();
        finish({ investigations: [{ code: 'CBC', name: 'CBC' }] });
        const order = service.getLabOrders(1)[0];
        const values = [{ analyte_code: 'HB', analyte_name: 'Hb', value: '6' }];
        service.saveLabResults({ orderId: order.id, values, note: 'City Lab' }, 10);

        expect(() => service.markLabResultsEnteredInError({ orderId: order.id }, 10)).toThrow('reason');
        const marked = service.markLabResultsEnteredInError({ orderId: order.id, reason: 'Another patient\'s report' }, 10);

        expect(marked).toMatchObject({ status: 'ordered', result_note: null, resulted_at: null, results: [] });
        expect(marked.errors).toEqual([expect.objectContaining({ reason: 'Another patient\'s report', marked_by_name: 'Dr House' })]);
        expect(JSON.stringify(marked.errors)).not.toContain('HB');
        const kept = db.prepare('SELECT * FROM lab_result_errors').get() as any;
        expect(kept.result_note).toBe('City Lab');
        expect(JSON.parse(kept.results_json)).toMatchObject([{ analyte_code: 'HB', value_num: 6 }]);
        expect(db.prepare("SELECT action FROM audit_logs WHERE table_name = 'lab_results' ORDER BY id DESC").get())
            .toMatchObject({ action: 'ENTERED_IN_ERROR' });
        expect(() => service.markLabResultsEnteredInError({ orderId: order.id, reason: 'again' }, 10)).toThrow('no results');
        // The right report can be entered afterwards.
        expect(service.saveLabResults({ orderId: order.id, values }, 10).status).toBe('resulted');
    });
});
