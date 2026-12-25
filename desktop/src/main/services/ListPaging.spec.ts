import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseService } from './DatabaseService';
import { TestDatabase } from '../testing/TestDatabase';

/** A list must never pass off one page of records as all of them. */
describe('list paging', () => {
    let db: TestDatabase;
    let service: DatabaseService;

    beforeEach(async () => {
        db = new TestDatabase();
        service = new DatabaseService();
        service.setDb(db);
        await service.migrate({ skipBackup: true });
        db.prepare('DELETE FROM patients').run();
        const patient = db.prepare('INSERT INTO patients (id, uuid, name) VALUES (?, ?, ?)');
        for (let i = 1; i <= 160; i++) patient.run(i, `p-${i}`, `Patient ${i}`);
    });

    afterEach(() => db.close());

    it('returns every patient unless a page is asked for', () => {
        expect(service.getPatients('')).toHaveLength(160);
        expect(service.getPatients('')[0]).not.toHaveProperty('total_count');

        const page: any[] = service.getPatients('', false, 100);
        expect(page).toHaveLength(100);
        expect(page[0].total_count).toBe(160);
        expect(service.getPatients('', false, 200)).toHaveLength(160);
        // Patient 1, and 100-160.
        expect((service.getPatients('Patient 1', false, 10) as any[])[0].total_count).toBe(72);
    });

    it('searches for %, _ and backslash as typed', () => {
        db.prepare("UPDATE patients SET name = 'Under_score' WHERE id = 1").run();
        expect(service.getPatients('_').map((p: any) => p.id)).toEqual([1]);
        expect(service.getPatients('%')).toEqual([]);
        expect(service.getPatients('\\')).toEqual([]);
    });

    it('counts all visits and searches past the page', () => {
        const visit = db.prepare(`INSERT INTO visits (patient_id, status, date, diagnosis, facility_id)
            VALUES (?, 'finished', ?, ?, 1)`);
        visit.run(1, '2020-01-01 10:00:00', '100% rare_thing');
        for (let i = 2; i <= 121; i++) visit.run(i, `2026-01-01 10:00:${String(i % 60).padStart(2, '0')}`, 'Fever');

        const page: any[] = service.getAllVisits(100);
        expect(page).toHaveLength(100);
        expect(page[0].total_count).toBe(121);
        expect(page.map((v) => v.diagnosis)).not.toContain('100% rare_thing');

        // The oldest visit is off the first page but a search still finds it.
        expect(service.getAllVisits(100, { query: '100% rare_' }).map((v: any) => v.patient_id)).toEqual([1]);
        expect(service.getAllVisits(100, { query: '0%_' })).toEqual([]);
        expect(service.getAllVisits(100, { query: 'Patient 121' }).map((v: any) => v.patient_id)).toEqual([121]);
        expect(service.getAllVisits(-1, { date: '2020-01-01' }).map((v: any) => v.patient_id)).toEqual([1]);
    });

    it('says how many audit entries there are', () => {
        for (let i = 0; i < 105; i++) service.logAudit('TEST', 'patients', i, null, `entry ${i}`);
        const logs: any[] = service.getAuditLogs(100);
        expect(logs).toHaveLength(100);
        expect(logs[0].total_count).toBeGreaterThanOrEqual(105);
    });
});
