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

describe('Billing a finished visit', () => {
    let db: any;
    let service: DatabaseService;

    beforeEach(async () => {
        db = new TestDatabase();
        db.exec('PRAGMA foreign_keys = ON');
        service = new DatabaseService();
        service.setDb(db);
        await service.migrate();
        db.prepare("INSERT INTO users (id, username, role, name, active, license_number) VALUES (10, 'doctor', 'doctor', 'Dr House', 1, 'L1')").run();
        db.prepare("INSERT INTO patients (id, uuid, name, age, gender) VALUES (1, 'p-1', 'Alice Johnson', 40, 'Female')").run();
        service.saveSettings({ consultation_fee: 300 });
    });

    afterEach(() => db.close());

    const finish = (visit: any = {}) => {
        const queueEntryId = Number(db.prepare("INSERT INTO patient_queue (patient_id, priority, status) VALUES (1, 1, 'waiting')")
            .run().lastInsertRowid);
        const encounter = service.beginConsultation({ patientId: 1, queueEntryId, startRequestId: `b${queueEntryId}` }, 10);
        service.completeConsultation({ encounterId: encounter.id, visit: { prescription: [], ...visit } }, 10);
        return Number(encounter.id);
    };

    it('suggests the doctor\'s fee, else the clinic fee, and carries no clinical text', () => {
        const plain = finish({ diagnosis: 'Secret', symptoms: 'Private' });
        const priced = finish({ amount_paid: 450 });
        const [row] = service.getBillingVisits({ visitId: plain });
        expect(row).toMatchObject({ visit_id: plain, patient_name: 'Alice Johnson', doctor_name: 'Dr House', suggested_fee: 300, fee_charged: false, invoices: [] });
        expect(JSON.stringify(row)).not.toMatch(/Secret|Private|diagnosis|prescription|symptoms|amount_paid/);
        expect(service.getBillingVisits({ visitId: priced })[0].suggested_fee).toBe(450);
    });

    it('bills the confirmed fee once and lists its lines and payments', () => {
        const visitId = finish({ amount_paid: 450 });
        const invoice: any = service.createInvoice({ visitId, consultationFee: 400 }, 10);
        service.recordPayment({ invoiceId: invoice.id, amount: 100, expectedDue: 400 }, 10);
        const [row] = service.getBillingVisits({ visitId });
        expect(row.fee_charged).toBe(true);
        expect(row.invoices[0].items).toMatchObject([{ description: 'Consultation fee', amount: 400 }]);
        expect(row.invoices[0].payments).toMatchObject([{ amount: 100 }]);
        expect(() => service.createInvoice({ visitId, consultationFee: 400 }, 10)).toThrow('already on an invoice');
    });

    it('refuses a second desk paying against a stale balance, but not a retry', () => {
        const visitId = finish();
        const invoice: any = service.createInvoice({ visitId }, 10);
        service.recordPayment({ invoiceId: invoice.id, amount: 100, expectedDue: 300, clientKey: 'a' }, 10);
        expect(() => service.recordPayment({ invoiceId: invoice.id, amount: 100, expectedDue: 300, clientKey: 'b' }, 10))
            .toThrow('changed since it was opened');
        expect(service.recordPayment({ invoiceId: invoice.id, amount: 100, expectedDue: 300, clientKey: 'a' }, 10).duplicate).toBe(true);
    });

    it('answers only for finished visits of this facility', () => {
        const visitId = finish();
        db.prepare('UPDATE visits SET facility_id = 99 WHERE id = ?').run(visitId);
        expect(service.getBillingVisits({ visitId })).toEqual([]);
        expect(() => service.getBillingVisits({} as any)).toThrow('visitId is required');
    });

    const day = (at = new Date()) =>
        `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`;

    it('lists one day of finished visits, billed or not, with nothing clinical', () => {
        const billed = finish({ diagnosis: 'Private finding', examination_notes: 'Private note' });
        const unbilled = finish();
        const earlier = finish();
        db.prepare("UPDATE visits SET date = datetime('now', '-3 days') WHERE id = ?").run(earlier);
        service.createInvoice({ visitId: billed }, 10);

        const rows: any[] = service.getBillingVisits({ date: day() });

        expect(rows.map((row) => row.visit_id)).toEqual([billed, unbilled]);
        expect(rows[1]).toMatchObject({ suggested_fee: 300, fee_charged: false, invoices: [] });
        expect(Object.keys(rows[0]).sort()).toEqual(['age', 'clinic_address', 'clinic_name', 'clinic_phone', 'date', 'doctor_name',
            'doctor_registration', 'entered_in_error', 'fee_charged', 'gender', 'invoices', 'mobile', 'mrn', 'patient_id',
            'patient_name', 'suggested_fee', 'visit_id']);
        expect(JSON.stringify(rows)).not.toContain('Private');
        expect(() => service.getBillingVisits({ date: '2026-02-30' })).toThrow('real calendar day');
    });

    it('answers for a set of visits and refuses a bad id', () => {
        const first = finish();
        const second = finish();
        expect(service.getBillingVisits({ visitIds: [second, first] }).map((row: any) => row.visit_id)).toEqual([first, second]);
        expect(service.getBillingVisits({ visitIds: [] })).toEqual([]);
        expect(() => service.getBillingVisits({ visitIds: [first, 'x' as any] })).toThrow('visitId is required');
    });

    it('keeps money taken on a visit entered in error where it can be given back', () => {
        const paid = finish();
        const unbilled = finish();
        const invoice: any = service.createInvoice({ visitId: paid }, 10);
        service.recordPayment({ invoiceId: invoice.id, amount: 300, method: 'upi' }, 10);
        service.markVisitEnteredInError(paid, 'wrong patient', 10);
        service.markVisitEnteredInError(unbilled, 'wrong patient', 10);

        const rows: any[] = service.getBillingVisits({ date: day() });

        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ visit_id: paid, entered_in_error: true });
        // The close names the visit, so its receipt can be opened from a review line.
        const close = service.getDailyClose(day());
        expect(close.review).toMatchObject([{ visit_id: paid, invoice_id: invoice.id }]);
        expect(close.collected).toBe(300);
    });
});
