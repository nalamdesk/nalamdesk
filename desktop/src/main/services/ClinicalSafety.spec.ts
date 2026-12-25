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

describe('Clinical Safety, Practitioner Provenance & Actionable Triage', () => {
    let db: any;
    let service: DatabaseService;

    beforeEach(async () => {
        db = new TestDatabase();
        db.exec('PRAGMA foreign_keys = ON');
        service = new DatabaseService();
        service.setDb(db);
        await service.migrate();

        // Doctors, nurse, admin
        db.prepare("INSERT INTO users (id, username, role, name, license_number, specialty, active) VALUES (10, 'dr_smith', 'doctor', 'Dr. Smith', 'MED-12345', 'Internal Medicine', 1)").run();
        db.prepare("INSERT INTO users (id, username, role, name, license_number, specialty, active) VALUES (11, 'dr_jones', 'doctor', 'Dr. Jones', 'MED-67890', 'Cardiology', 1)").run();
        db.prepare("INSERT INTO users (id, username, role, name, active) VALUES (20, 'nurse_nancy', 'nurse', 'Nurse Nancy', 1)").run();
        db.prepare("INSERT INTO users (id, username, role, name, active) VALUES (99, 'admin', 'admin', 'System Admin', 1)").run();

        // Patients
        db.prepare("INSERT INTO patients (id, uuid, name, mobile, age, gender) VALUES (1, 'p-1', 'Alice Green', '9876543210', 30, 'female')").run();
        db.prepare("INSERT INTO patients (id, uuid, name, mobile, age, gender) VALUES (2, 'p-2', 'Bob Brown', '9876543211', 45, 'male')").run();
    });

    afterEach(() => db.close());

    function queuePatient(patientId: number, options?: any) {
        return service.addToQueue(patientId, options, 20);
    }

    describe('Track A: Practitioner Provenance (Issue #11)', () => {
        it('requires an active licensed doctor to begin consultation', () => {
            const q = queuePatient(1);
            const qId = Number(q.lastInsertRowid);

            // Admin cannot begin encounter without doctorId
            expect(() => service.beginConsultation({ patientId: 1, queueEntryId: qId, startRequestId: 'req-admin' }, 99))
                .toThrow('Clinical authoring requires an active licensed practitioner');

            // Doctor can begin encounter
            const enc = service.beginConsultation({ patientId: 1, queueEntryId: qId, startRequestId: 'req-doc' }, 10);
            expect(enc.doctor_id).toBe(10);
            expect(enc.author_id).toBe(10);
            expect(enc.doctor_license).toMatchObject({
                name: 'Dr. Smith',
                license_number: 'MED-12345',
                specialty: 'Internal Medicine'
            });
        });

        it('rejects cross-attribution by non-admins; admin attribution needs a reason', () => {
            const q = queuePatient(1);
            const qId = Number(q.lastInsertRowid);

            // Nurse starting encounter on behalf of Dr. Jones (11) is refused:
            // consultations must be started under your own name.
            expect(() => service.beginConsultation({ patientId: 1, queueEntryId: qId, doctorId: 11, startRequestId: 'req-nurse' }, 20))
                .toThrow('under your own name');

            // Admin naming another doctor without a reason is refused.
            expect(() => service.beginConsultation({ patientId: 1, queueEntryId: qId, doctorId: 11, startRequestId: 'req-admin-noreason' }, 99))
                .toThrow('reason is required');

            // Admin attribution with a recorded reason succeeds.
            const enc = service.beginConsultation({ patientId: 1, queueEntryId: qId, doctorId: 11, attributionReason: 'Covering night shift', startRequestId: 'req-admin-cover' }, 99);
            expect(enc.doctor_id).toBe(11);
            expect(enc.author_id).toBe(99);
            expect(enc.doctor_license).toMatchObject({
                name: 'Dr. Jones',
                license_number: 'MED-67890'
            });

            // Author (admin) and responsible doctor can save consultation progress
            const saved = service.saveConsultationProgress({
                encounterId: enc.id,
                visit: { symptoms: 'Sore throat and cough' }
            }, 99);
            expect(saved.symptoms).toBe('Sore throat and cough');

            // Unrelated doctor cannot access
            expect(() => service.saveConsultationProgress({ encounterId: enc.id, visit: {} }, 10))
                .toThrow('Only the responsible practitioner can access this encounter');
        });

        it('rejects access if practitioner is deactivated', () => {
            const q = queuePatient(1);
            const qId = Number(q.lastInsertRowid);
            const enc = service.beginConsultation({ patientId: 1, queueEntryId: qId, startRequestId: 'req-active' }, 10);

            // Deactivate Dr. Smith
            db.prepare('UPDATE users SET active = 0 WHERE id = 10').run();
            expect(() => service.saveConsultationProgress({ encounterId: enc.id, visit: { symptoms: 'fever' } }, 10))
                .toThrow('User is deactivated');
        });
    });

    describe('Track B: Longitudinal Allergies, Conditions & Prescribing Conflicts (Issue #15)', () => {
        it('performs CRUD on allergies and returns active sorted by severity', () => {
            service.saveAllergy({
                patient_id: 1,
                substance: 'Penicillin',
                severity: 'life-threatening',
                reaction: 'Anaphylaxis',
                status: 'active'
            }, 10);

            service.saveAllergy({
                patient_id: 1,
                substance: 'Aspirin',
                severity: 'mild',
                reaction: 'Upset stomach',
                status: 'active'
            }, 10);

            const allergies = service.getAllergies(1);
            expect(allergies).toHaveLength(2);
            // Penicillin (life-threatening) appears before Aspirin (mild)
            expect(allergies[0].substance).toBe('Penicillin');
            expect(allergies[0].severity).toBe('life-threatening');
            expect(allergies[1].substance).toBe('Aspirin');

            // Delete allergy -> entered-in-error: row stays, leaves active lists
            service.deleteAllergy(allergies[1].id, 10);
            const remaining = service.getAllergies(1);
            expect(remaining).toHaveLength(2);
            expect(remaining.find((a: any) => a.substance === 'Aspirin')?.status).toBe('entered-in-error');
            expect(service.getPatientSafetyContext(1).has_active_allergies).toBe(true);
        });

        it('detects prescription conflict with active allergy and blocks unless override reason provided', () => {
            service.saveAllergy({
                patient_id: 1,
                substance: 'Amoxicillin',
                severity: 'severe',
                status: 'active'
            }, 10);

            const q = queuePatient(1);
            const enc = service.beginConsultation({ patientId: 1, queueEntryId: Number(q.lastInsertRowid), startRequestId: 'req-allergy' }, 10);

            // Saving prescription containing Amoxicillin without override reason should throw
            expect(() => service.saveConsultationProgress({
                encounterId: enc.id,
                visit: {
                    prescription: [{ medicine: 'Amoxicillin 500mg', dosage: '1 tab', frequency: 'TID' }]
                }
            }, 10)).toThrow(/conflicting with active allergy 'Amoxicillin'/);

            // Providing override reason allows it to succeed
            const saved = service.saveConsultationProgress({
                encounterId: enc.id,
                visit: {
                    prescription: [{ medicine: 'Amoxicillin 500mg', dosage: '1 tab', frequency: 'TID' }],
                    allergy_override_reason: 'Patient confirmed prior desensitization therapy'
                }
            }, 10);
            expect(saved.allergy_override_reason).toBe('Patient confirmed prior desensitization therapy');
        });

        it('blocks a brand or drug of the class the allergy names, until a reason is given', () => {
            service.saveAllergy({ patient_id: 1, substance: 'Penicillin', severity: 'severe', status: 'active' }, 10);
            const q = queuePatient(1);
            const enc = service.beginConsultation({ patientId: 1, queueEntryId: Number(q.lastInsertRowid), startRequestId: 'req-class' }, 10);
            const prescription = [{ medicine: 'Augmentin 625', generic_name: 'Amoxicillin + Clavulanate', dosage: '625mg', frequency: '1-0-1' }];

            expect(() => service.saveConsultationProgress({ encounterId: enc.id, visit: { prescription } }, 10))
                .toThrow(/'Augmentin 625' conflicting with active allergy 'Penicillin'/);
            expect(() => service.importExternalMedication(1, { medicine_name: 'Amoxicillin' }, null, 10))
                .toThrow(/conflicting with active allergy 'Penicillin'/);

            const saved = service.saveConsultationProgress({
                encounterId: enc.id,
                visit: { prescription, allergy_override_reason: 'Tolerated before' }
            }, 10);
            expect(saved.allergy_override_reason).toBe('Tolerated before');
        });

        it('auto-syncs prescribed medications into patient_medications upon completion', () => {
            const q = queuePatient(1);
            const enc = service.beginConsultation({ patientId: 1, queueEntryId: Number(q.lastInsertRowid), startRequestId: 'req-finish' }, 10);

            service.completeConsultation({
                encounterId: enc.id,
                visit: {
                    diagnosis: 'Acute Bronchitis',
                    prescription: [
                        { medicine: 'Azithromycin 250mg', form: 'Tab', route: 'Oral', dosage: '1 tab', frequency: 'OD', duration: '3 days' },
                        { medicine: 'Paracetamol 650mg', form: 'Tab', route: 'Oral', dosage: '1 tab', frequency: 'SOS', duration: '3 days' }
                    ]
                }
            }, 10);

            const meds = service.getMedications(1);
            expect(meds).toHaveLength(2);
            expect(meds.some((m: any) => m.medicine_name === 'Azithromycin 250mg')).toBe(true);
            expect(meds.some((m: any) => m.medicine_name === 'Paracetamol 650mg')).toBe(true);
        });

        it('derives course end dates from durations and completes past-due courses', () => {
            const q = queuePatient(1);
            const enc = service.beginConsultation({ patientId: 1, queueEntryId: Number(q.lastInsertRowid), startRequestId: 'req-kb3' }, 10);

            service.completeConsultation({
                encounterId: enc.id,
                visit: {
                    diagnosis: 'Acute infection',
                    prescription: [
                        { medicine: 'Amoxicillin 500mg', form: 'Cap', route: 'Oral', dosage: '1 cap', frequency: '1-1-1', duration: '3 days' },
                        { medicine: 'Metformin 500mg', form: 'Tab', route: 'Oral', dosage: '1 tab', frequency: '1-0-1', duration: 'until review' }
                    ]
                }
            }, 10);

            const meds = service.getMedications(1);
            const acute = meds.find((m: any) => m.medicine_name === 'Amoxicillin 500mg');
            const chronic = meds.find((m: any) => m.medicine_name === 'Metformin 500mg');
            expect(acute.status).toBe('active');
            expect(acute.end_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
            expect(chronic.status).toBe('active');
            expect(chronic.end_date).toBeNull();

            // Backdate the acute course past its end: the sweep completes it,
            // while the open-ended course stays active.
            const past = new Date();
            past.setUTCDate(past.getUTCDate() - 1);
            db.prepare('UPDATE patient_medications SET end_date = ? WHERE id = ?')
                .run(past.toISOString().slice(0, 10), acute.id);
            service.sweepExpiredMedications();
            const after = service.getMedications(1);
            expect(after.find((m: any) => m.medicine_name === 'Amoxicillin 500mg').status).toBe('completed');
            expect(after.find((m: any) => m.medicine_name === 'Metformin 500mg').status).toBe('active');
        });

        it('consolidates patient safety context into a single profile', () => {
            service.saveAllergy({
                patient_id: 1,
                substance: 'Sulfa Drugs',
                severity: 'severe',
                status: 'active'
            }, 10);
            service.saveCondition({
                patient_id: 1,
                condition_name: 'Hypertension',
                code: 'I10',
                clinical_status: 'active'
            }, 10);

            const safety = service.getPatientSafetyContext(1);
            expect(safety.has_active_allergies).toBe(true);
            expect(safety.has_life_threatening_allergies).toBe(true);
            expect(safety.active_conditions).toHaveLength(1);
            expect(safety.active_conditions[0].condition_name).toBe('Hypertension');
        });

        it('updates existing allergies, conditions, and medications', () => {
            // Allergy update
            const allergy = service.saveAllergy({
                patient_id: 1,
                substance: 'Peanuts',
                criticality: 'low',
                status: 'active'
            }, 10);
            expect(allergy.criticality).toBe('low');

            const updatedAllergy = service.saveAllergy({
                id: allergy.id,
                patient_id: 1,
                substance: 'Peanuts',
                criticality: 'high',
                severity: 'severe',
                status: 'active'
            }, 10);
            expect(updatedAllergy.criticality).toBe('high');
            expect(updatedAllergy.severity).toBe('severe');

            // Condition update and delete
            const condition = service.saveCondition({
                patient_id: 1,
                condition_name: 'Asthma',
                clinical_status: 'active'
            }, 10);
            expect(condition.condition_name).toBe('Asthma');

            const updatedCondition = service.saveCondition({
                id: condition.id,
                patient_id: 1,
                condition_name: 'Severe Asthma',
                clinical_status: 'resolved'
            }, 10);
            expect(updatedCondition.condition_name).toBe('Severe Asthma');
            expect(updatedCondition.clinical_status).toBe('resolved');

            service.deleteCondition(condition.id, 10);
            const conditions = service.getConditions(1);
            expect(conditions).toHaveLength(1);
            expect(conditions[0].clinical_status).toBe('entered-in-error');

            // Medication update and delete
            const med = service.saveMedication({
                patient_id: 1,
                medicine_name: 'Metformin 500mg',
                dosage: '1 tab',
                frequency: 'BD'
            }, 10);
            expect(med.medicine_name).toBe('Metformin 500mg');

            const updatedMed = service.saveMedication({
                id: med.id,
                patient_id: 1,
                medicine_name: 'Metformin 1000mg',
                dosage: '1 tab',
                frequency: 'BD',
                status: 'active'
            }, 10);
            expect(updatedMed.medicine_name).toBe('Metformin 1000mg');

            service.deleteMedication(med.id, 10);
            const meds = service.getMedications(1);
            expect(meds).toHaveLength(1);
            expect(meds[0].status).toBe('entered-in-error');
        });

        it('enforces input validation rules on allergy, condition, and medication mutations', () => {
            expect(() => service.saveAllergy(null)).toThrow('Allergy data is required');
            expect(() => service.saveAllergy({})).toThrow('patient_id is required');
            expect(() => service.saveAllergy({ patient_id: 1 })).toThrow('substance is required');

            expect(() => service.saveCondition(null)).toThrow('Condition data is required');
            expect(() => service.saveCondition({})).toThrow('patient_id is required');
            expect(() => service.saveCondition({ patient_id: 1 })).toThrow('condition_name is required');

            expect(() => service.saveMedication(null)).toThrow('Medication data is required');
            expect(() => service.saveMedication({})).toThrow('patient_id is required');
            expect(() => service.saveMedication({ patient_id: 1 })).toThrow('medicine_name is required');
        });

        it('does not duplicate active medications when auto-syncing duplicate prescribed drugs', () => {
            service.saveMedication({
                patient_id: 1,
                medicine_name: 'Cetirizine 10mg',
                status: 'active'
            }, 10);

            const q = queuePatient(1);
            const enc = service.beginConsultation({ patientId: 1, queueEntryId: Number(q.lastInsertRowid), startRequestId: 'req-dup-med' }, 10);

            service.completeConsultation({
                encounterId: enc.id,
                visit: {
                    prescription: [
                        { medicine: 'Cetirizine 10mg', form: 'Tab', route: 'Oral', dosage: '1 tab', frequency: 'HS', duration: '5 days' }
                    ]
                }
            }, 10);

            const meds = service.getMedications(1);
            expect(meds.filter((m: any) => m.medicine_name === 'Cetirizine 10mg')).toHaveLength(1);
        });
    });

    describe('Track C: Actionable Urgency, Triage History & Abnormal Vitals (Issue #17 & #53)', () => {
        it('sorts queue by urgency priority (immediate > urgent > priority > routine)', () => {
            service.addToQueue(1, { urgency: 'routine', priority: 1, triage_notes: 'Regular checkup' }, 20);
            service.addToQueue(2, { urgency: 'immediate', priority: 4, triage_notes: 'Severe chest pain' }, 20);

            const queue = service.getQueue();
            expect(queue[0].patient_id).toBe(2);
            expect(queue[0].urgency).toBe('immediate');
            expect(queue[1].patient_id).toBe(1);
            expect(queue[1].urgency).toBe('routine');
        });

        it('records initial triage and logs reassessment in queue_triage_history', () => {
            const added = service.addToQueue(1, { urgency: 'routine', priority: 1, triage_notes: 'Normal walk-in' }, 20);
            const queueId = Number(added.lastInsertRowid);

            // Verify initial triage history
            let history = service.getQueueTriageHistory(queueId);
            expect(history).toHaveLength(1);
            expect(history[0].new_urgency).toBe('routine');

            // Reassess triage to Urgent
            service.reassessQueueTriage(queueId, 'urgent', 'Patient developed acute shortness of breath', 10);

            history = service.getQueueTriageHistory(queueId);
            expect(history).toHaveLength(2);
            expect(history[0].previous_priority).toBe(1);
            expect(history[0].new_urgency).toBe('urgent');
            expect(history[0].reason).toBe('Patient developed acute shortness of breath');
            expect(history[0].assessor_name).toBe('Dr. Smith');

            const queue = service.getQueue();
            expect(queue[0].urgency).toBe('urgent');
            expect(queue[0].priority).toBe(3);
        });

        it('flags queue card with abnormal vitals alerts', () => {
            const added = service.addToQueue(1, { urgency: 'routine', priority: 1 }, 20);
            const queueId = Number(added.lastInsertRowid);

            // Record abnormal vitals linked to this queue entry
            service.saveVitals({
                patient_id: 1,
                queue_entry_id: queueId,
                systolic_bp: 175,
                diastolic_bp: 105,
                pulse: 125,
                temperature: 103.5
            }, 20);

            const queue = service.getQueue();
            expect(queue[0].has_abnormal_vitals).toBe(true);
            expect(queue[0].vitals_alerts.length).toBeGreaterThanOrEqual(3);
            expect(queue[0].vitals_alerts.some((a: string) => a.includes('Critical Systolic BP'))).toBe(true);
            expect(queue[0].vitals_alerts.some((a: string) => a.includes('Fever'))).toBe(true);
        });

        it('disallows reassessing completed queue entries', () => {
            const added = service.addToQueue(1, { urgency: 'routine', priority: 1 }, 20);
            const queueId = Number(added.lastInsertRowid);

            const enc = service.beginConsultation({ patientId: 1, queueEntryId: queueId, startRequestId: 'req-comp' }, 10);
            service.completeConsultation({ encounterId: enc.id, visit: { diagnosis: 'Done' } }, 10);

            expect(() => service.reassessQueueTriage(queueId, 'immediate', 'Too late', 10))
                .toThrow('Cannot reassess triage for completed queue entry');
        });

        it('correctly evaluates Celsius vitals in the queue without false hypothermia', () => {
            const added = service.addToQueue(1, { urgency: 'routine', priority: 1 }, 20);
            const queueId = Number(added.lastInsertRowid);

            service.saveVitals({
                patient_id: 1,
                queue_entry_id: queueId,
                temperature: 37,
                pulse: 72,
                systolic_bp: 120,
                diastolic_bp: 80,
                units: { temperature: '°C' }
            }, 20);

            const queue = service.getQueue();
            expect(queue[0].has_abnormal_vitals).toBe(false);
            expect(queue[0].vitals_alerts).toHaveLength(0);
        });

        it('preserves triage history audit records when queue entries are removed', () => {
            const added = service.addToQueue(1, { urgency: 'routine', priority: 1 }, 20);
            const queueId = Number(added.lastInsertRowid);

            service.reassessQueueTriage(queueId, 'urgent', 'Patient feels dizzy', 20);
            const historyBefore = service.getQueueTriageHistory(queueId);
            expect(historyBefore).toHaveLength(2);

            service.removeFromQueue(queueId, 99);

            const historyAfter = service.getQueueTriageHistory(queueId);
            expect(historyAfter).toHaveLength(2);
            expect(historyAfter[0].urgency_label).toBe('urgent');
            expect(historyAfter[0].reason).toBe('Patient feels dizzy');
        });

        it('allows admin or non-doctor staff to start consultation when providing doctorId', () => {
            const added = service.addToQueue(1, { urgency: 'routine', priority: 1 }, 20);
            const queueId = Number(added.lastInsertRowid);

            // Admin starts consultation providing doctorId plus a recorded reason
            const enc = service.beginConsultation({
                patientId: 1,
                queueEntryId: queueId,
                startRequestId: 'req-admin-delegated',
                doctorId: 10,
                attributionReason: 'Front-desk intake'
            }, 99);

            expect(enc).toBeTruthy();
            expect(enc.doctor_id).toBe(10); // Active doctor Dr. Smith
            expect(enc.author_id).toBe(99); // Admin actor
            expect(enc.doctor_license?.license_number).toBe('MED-12345');

            // Admin who authored it can also save consultation progress
            service.saveConsultationProgress({
                encounterId: enc.id,
                visit: { diagnosis: 'Admin initial intake', amount_paid: 50 }
            }, 99);

            const updated = service.getEncounterById(enc.id);
            expect(updated.diagnosis).toBe('Admin initial intake');
        });

        it('enforces validation rules for triage reassessment', () => {
            const added = service.addToQueue(1, { urgency: 'routine', priority: 1 }, 20);
            const queueId = Number(added.lastInsertRowid);

            expect(() => service.reassessQueueTriage(0, 'urgent', 'Patient worsening')).toThrow('queueId is required');
            expect(() => service.reassessQueueTriage(queueId, '', 'Patient worsening')).toThrow('newUrgency is required');
            expect(() => service.reassessQueueTriage(queueId, 'urgent', '')).toThrow('A clinical reason is required for triage reassessment');
            expect(() => service.reassessQueueTriage(queueId, 'urgent', '   ')).toThrow('A clinical reason is required for triage reassessment');
            expect(() => service.reassessQueueTriage(999999, 'urgent', 'Patient worsening')).toThrow('Queue entry not found');
        });

        it('delegates condition and medicine catalog search and creation', () => {
            const cond = service.createCondition({
                name: 'Asthma, unspecified'
            });
            expect(cond).toBeTruthy();

            const condResults = service.searchConditions('Asthma');
            expect(condResults.length).toBeGreaterThan(0);

            const med = service.createMedicine({
                name: 'Amoxicillin 500mg Capsule',
                dosage_form: 'capsule',
                strength: '500mg'
            });
            expect(med).toBeTruthy();

            const medResults = service.searchMedicines('Amoxicillin');
            expect(medResults.length).toBeGreaterThan(0);
        });
    });

    describe('Practice report', () => {
        const today = () => {
            const d = new Date();
            return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        };
        function finish(patientId: number, diagnosis: string, key: string) {
            const q: any = queuePatient(patientId);
            const enc = service.beginConsultation({ patientId, queueEntryId: Number(q.lastInsertRowid), startRequestId: key }, 10);
            return service.completeConsultation({ encounterId: enc.id, visit: { diagnosis } }, 10);
        }

        it('counts visits, new vs returning patients, doctors and diagnoses for the range', () => {
            const old = finish(1, 'Hypertension', 'rp-1');
            db.exec(`UPDATE visits SET date = datetime('now', '-40 days') WHERE id = ${old.id}`);
            finish(1, 'hypertension ', 'rp-2');
            finish(2, 'Asthma', 'rp-3');

            const r: any = service.getPracticeReport(today(), today());
            expect(r.visits).toBe(2);
            expect(r.patients).toBe(2);
            expect(r.newPatients).toBe(1);
            expect(r.returningPatients).toBe(1);
            expect(r.byDay).toEqual([{ day: today(), visits: 2 }]);
            expect(r.byDoctor[0].visits).toBe(2);
            expect(r.topDiagnoses.map((d: any) => d.visits)).toEqual([1, 1]);
            expect(r.collections.collected).toBe(0);
        });

        it('charges the consultation fee once per visit, and again if that invoice is voided', () => {
            service.saveSettings({ consultation_fee: 300 });
            const visit = finish(1, 'Asthma', 'rp-fee');
            const bill = () => service.createInvoice(
                { visitId: visit.id, items: [{ description: 'Dressing', rate: 100 }] }, 99) as any;
            const first = bill();
            expect(first.total).toBe(400);
            expect(bill().total).toBe(100);
            service.voidInvoice(first.id, 'wrong patient', 99);
            expect(bill().total).toBe(400);
        });

        it('leaves voided invoices out of the billed total', () => {
            const visit = finish(1, 'Asthma', 'rp-void');
            const kept: any = service.createInvoice({ visitId: visit.id, items: [{ description: 'Visit', rate: 100 }] }, 99);
            const voided: any = service.createInvoice({ visitId: visit.id, items: [{ description: 'Twice', rate: 250 }] }, 99);
            service.voidInvoice(voided.id, 'entered twice', 99);
            expect(service.getPracticeReport(today(), today()).collections).toMatchObject({ billed: kept.total, invoices: 1 });
        });

        it('rejects bad or oversized ranges', () => {
            expect(() => service.getPracticeReport('2026-02-30', '2026-03-01')).toThrow('real date');
            expect(() => service.getPracticeReport('2026-03-02', '2026-03-01')).toThrow('before');
            expect(() => service.getPracticeReport('2024-01-01', '2026-01-01')).toThrow('one year');
        });
    });

    describe('Follow-ups (review after)', () => {
        const isoIn = (days: number) => {
            const d = new Date();
            d.setDate(d.getDate() + days);
            return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        };
        function finishWithFollowUp(patientId: number, followUp: string | undefined, key: string) {
            const q: any = queuePatient(patientId);
            const enc = service.beginConsultation({ patientId, queueEntryId: Number(q.lastInsertRowid), startRequestId: key }, 10);
            service.saveConsultationProgress({ encounterId: enc.id, visit: { diagnosis: 'Hypertension', follow_up_date: followUp } }, 10);
            return service.completeConsultation({ encounterId: enc.id, visit: { diagnosis: 'Hypertension', follow_up_date: followUp } }, 10);
        }

        it('lists follow-ups due within a week, oldest first, and hides later ones', () => {
            const overdue = finishWithFollowUp(1, isoIn(-2), 'fu-1');
            finishWithFollowUp(2, isoIn(30), 'fu-2');
            expect(overdue.follow_up_date).toBe(isoIn(-2));

            const due = service.getFollowUps();
            expect(due.map((f: any) => [f.patient_name, f.days_until_due])).toEqual([['Alice Green', -2]]);
            expect(due[0].seen_since).toBe(false);
            expect(service.getFollowUps(isoIn(31))).toHaveLength(2);
        });

        it('clears with an empty date, and closes as done or dismissed with a reason', () => {
            const q: any = queuePatient(1);
            const enc = service.beginConsultation({ patientId: 1, queueEntryId: Number(q.lastInsertRowid), startRequestId: 'fu-clear' }, 10);
            service.saveConsultationProgress({ encounterId: enc.id, visit: { diagnosis: 'Cough', follow_up_date: isoIn(1) } }, 10);
            service.completeConsultation({ encounterId: enc.id, visit: { diagnosis: 'Cough', follow_up_date: '' } }, 10);
            expect(service.getFollowUps()).toHaveLength(0);

            finishWithFollowUp(2, isoIn(0), 'fu-close');
            const [open] = service.getFollowUps();
            expect(() => service.closeFollowUp({ id: open.id, status: 'dismissed' }, 30)).toThrow('reason');
            expect(() => service.closeFollowUp({ id: open.id, status: 'later' }, 30)).toThrow();
            service.closeFollowUp({ id: open.id, status: 'done' }, 30);
            expect(service.getFollowUps()).toHaveLength(0);
            expect(service.closeFollowUp({ id: open.id, status: 'done' }, 30).changes).toBe(0);
        });

        it('rejects a malformed date and flags a patient seen again since', () => {
            const q: any = queuePatient(1);
            const enc = service.beginConsultation({ patientId: 1, queueEntryId: Number(q.lastInsertRowid), startRequestId: 'fu-bad' }, 10);
            expect(() => service.saveConsultationProgress({ encounterId: enc.id, visit: { diagnosis: 'X', follow_up_date: '12/01/2026' } }, 10))
                .toThrow('YYYY-MM-DD');
            service.completeConsultation({ encounterId: enc.id, visit: { diagnosis: 'X', follow_up_date: isoIn(-1) } }, 10);
            db.exec(`UPDATE visits SET date = datetime('now', '-3 days') WHERE id = ${enc.id}`);
            finishWithFollowUp(1, undefined, 'fu-again');
            const [first] = service.getFollowUps();
            expect(first.visit_id).toBe(enc.id);
            expect(first.seen_since).toBe(true);
        });
    });

    describe('Investigations (lab orders and results)', () => {
        function consult(patientId: number, investigations: any[], key: string) {
            const q: any = queuePatient(patientId);
            const enc = service.beginConsultation({ patientId, queueEntryId: Number(q.lastInsertRowid), startRequestId: key }, 10);
            service.saveConsultationProgress({ encounterId: enc.id, visit: { diagnosis: 'Diabetes', investigations } }, 10);
            return enc;
        }

        it('orders tests from the visit, drops removed ones, and keeps them on the visit', () => {
            const enc = consult(1, [{ code: 'HBA1C', name: 'HbA1c' }, { code: 'LIPID', name: 'Lipid profile' }], 'lab-1');
            service.saveConsultationProgress({ encounterId: enc.id, visit: { diagnosis: 'Diabetes', investigations: [{ code: 'HBA1C', name: 'HbA1c' }] } }, 10);
            const done = service.completeConsultation({ encounterId: enc.id, visit: { diagnosis: 'Diabetes', investigations: [{ code: 'HBA1C', name: 'HbA1c' }] } }, 10);
            expect(done.investigations.map((i: any) => i.code)).toEqual(['HBA1C']);
            const orders = service.getLabOrders(1);
            expect(orders).toHaveLength(1);
            expect(orders[0]).toMatchObject({ test_code: 'HBA1C', status: 'ordered', ordered_by: 10 });
        });

        it('records results with H/L flags, corrects them, and trends across visits', () => {
            consult(1, [{ code: 'HBA1C', name: 'HbA1c' }], 'lab-2');
            const [order] = service.getLabOrders(1);
            const saved: any = service.saveLabResults({ orderId: order.id, values: [
                { analyte_code: 'HBA1C', analyte_name: 'HbA1c', value: '8.4', unit: '%', ref_low: 4, ref_high: 5.7 },
                { analyte_code: 'NOTE', analyte_name: 'Comment', value: '', text: true }
            ] }, 20);
            expect(saved.status).toBe('resulted');
            expect(saved.results).toEqual([expect.objectContaining({ analyte_code: 'HBA1C', value_num: 8.4, flag: 'H', recorded_by: 20 })]);
            const fixed: any = service.saveLabResults({ orderId: order.id, values: [
                { analyte_code: 'HBA1C', analyte_name: 'HbA1c', value: '5.1', unit: '%', ref_low: 4, ref_high: 5.7 }
            ] }, 20);
            expect(fixed.results).toHaveLength(1);
            expect(fixed.results[0]).toMatchObject({ value_num: 5.1, flag: null });
            expect(() => service.saveLabResults({ orderId: order.id, values: [] }, 20)).toThrow('at least one');
        });

        it('withdraws a value that is blanked in a correction', () => {
            consult(1, [{ code: 'CBC', name: 'Complete blood count' }], 'lab-blank');
            const id = service.getLabOrders(1)[0].id;
            const value = (code: string, v: string) => ({ analyte_code: code, analyte_name: code, value: v });
            service.saveLabResults({ orderId: id, values: [value('HB', '12'), value('WBC', '7000')] }, 10);
            const order: any = service.saveLabResults(
                { orderId: id, values: [value('HB', '13'), value('WBC', '')] }, 10);
            expect(order.results.map((r: any) => [r.analyte_code, r.value_num])).toEqual([['HB', 13]]);
        });

        it('cancels only unresulted tests, with a reason', () => {
            consult(2, [{ code: 'CBC', name: 'Complete blood count' }], 'lab-3');
            const [order] = service.getLabOrders(2);
            expect(() => service.cancelLabOrder({ orderId: order.id }, 10)).toThrow('reason');
            service.cancelLabOrder({ orderId: order.id, reason: 'Patient did it elsewhere' }, 10);
            expect(service.getLabOrders(2)[0]).toMatchObject({ status: 'cancelled', cancel_reason: 'Patient did it elsewhere' });
            expect(() => service.saveLabResults({ orderId: order.id, values: [{ analyte_code: 'HB', analyte_name: 'Hb', value: '12' }] }, 20))
                .toThrow('cancelled');
        });
    });

    describe('Pharmacy stock and dispensing', () => {
        const isoIn = (days: number) => {
            const d = new Date();
            d.setDate(d.getDate() + days);
            return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        };
        function finishWithRx(patientId: number, key: string) {
            const q: any = queuePatient(patientId);
            const enc = service.beginConsultation({ patientId, queueEntryId: Number(q.lastInsertRowid), startRequestId: key }, 10);
            return service.completeConsultation({ encounterId: enc.id, visit: { diagnosis: 'Fever', prescription: [
                { medicine: 'Paracetamol 650', form: 'Tab', route: 'Oral', dosage: '1 tab', frequency: '1-1-1', duration: '3 days' }
            ] } }, 10);
        }

        it('receives batches, reports on hand, and flags low and expiring stock', () => {
            service.receiveStock({ medicine_name: 'Paracetamol 650', batch_no: 'A1', expiry_date: isoIn(30), qty: 10, mrp: 2 }, 30);
            service.receiveStock({ medicine_name: 'paracetamol 650 ', batch_no: 'B2', expiry_date: isoIn(400), qty: 20, mrp: 2.5 }, 30);
            service.receiveStock({ medicine_name: 'Paracetamol 650', batch_no: 'OLD', expiry_date: isoIn(-1), qty: 5, mrp: 2 }, 30);
            service.setReorderLevel({ medicine_name: 'Paracetamol 650', reorder_level: 40 });
            const [item] = service.getStock();
            expect(item).toMatchObject({ on_hand: 30, expired_qty: 5, nearest_expiry: isoIn(30), low: true, expiring_soon: true });
            expect(() => service.receiveStock({ medicine_name: 'X', batch_no: 'Z', expiry_date: '2026-13-01', qty: 1 }, 30)).toThrow('Expiry');
            expect(() => service.receiveStock({ medicine_name: 'X', batch_no: 'Z', expiry_date: isoIn(10), qty: 0 }, 30)).toThrow('Quantity');
        });

        it('finds stock received as a catalog medicine for a typed prescription line', () => {
            const id = Number((db.prepare('SELECT id FROM medicine_catalog LIMIT 1').get() as any).id);
            service.receiveStock({ medicine_id: id, medicine_name: 'Paracetamol 650', batch_no: 'C1', expiry_date: isoIn(90), qty: 12 }, 30);
            const visit = finishWithRx(1, 'rx-typed');
            expect(service.getDispensePlan(visit.id).lines[0]).toMatchObject({ in_stock: 12, dispensed_qty: 0 });
            service.dispenseVisit({ visitId: visit.id, lines: [{ medicine: 'Paracetamol 650', qty: 3 }] }, 30);
            expect(service.getDispensePlan(visit.id).lines[0]).toMatchObject({ in_stock: 9, dispensed_qty: 3 });
        });

        it('keeps the allergy override reason when a finished visit is corrected', () => {
            const visit = finishWithRx(1, 'rx-override');
            db.prepare(`UPDATE visits SET allergy_override_reason = 'benefit outweighs risk' WHERE id = ?`).run(visit.id);
            service.saveVisit({ id: visit.id, diagnosis: 'Viral fever', allergy_override_reason: '' }, 10);
            expect((db.prepare('SELECT allergy_override_reason AS r FROM visits WHERE id = ?').get(visit.id) as any).r)
                .toBe('benefit outweighs risk');
        });

        it('dispenses first-expiring unexpired stock first and refuses short stock whole', () => {
            const a: any = service.receiveStock({ medicine_name: 'Paracetamol 650', batch_no: 'A1', expiry_date: isoIn(30), qty: 4, mrp: 2 }, 30);
            service.receiveStock({ medicine_name: 'Paracetamol 650', batch_no: 'B2', expiry_date: isoIn(400), qty: 20, mrp: 2.5 }, 30);
            service.receiveStock({ medicine_name: 'Paracetamol 650', batch_no: 'OLD', expiry_date: isoIn(-1), qty: 50, mrp: 1 }, 30);
            const visit = finishWithRx(1, 'rx-1');
            const plan: any = service.getDispensePlan(visit.id);
            expect(plan.lines[0]).toMatchObject({ medicine: 'Paracetamol 650', in_stock: 24, dispensed_qty: 0 });

            expect(() => service.dispenseVisit({ visitId: visit.id, lines: [{ medicine: 'Paracetamol 650', qty: 25 }] }, 30))
                .toThrow('Only 24');
            const out: any = service.dispenseVisit({ visitId: visit.id, lines: [{ medicine: 'Paracetamol 650', qty: 9 }] }, 30);
            expect(out.taken.map((t: any) => [t.batch_no, t.qty])).toEqual([['A1', 4], ['B2', 5]]);
            expect(out.total).toBe(4 * 2 + 5 * 2.5);
            expect(service.getDispensePlan(visit.id).lines[0]).toMatchObject({ in_stock: 15, dispensed_qty: 9 });
            const moves = db.prepare('SELECT SUM(qty) AS s FROM stock_moves WHERE batch_id = ?').get(a.id) as any;
            expect(moves.s).toBe(0);
            // A used-up medicine stays listed as out of stock, without its empty batch.
            service.dispenseVisit({ visitId: visit.id, lines: [{ medicine: 'Paracetamol 650', qty: 15 }] }, 30);
            const [item] = service.getStock();
            expect(item).toMatchObject({ medicine_name: 'Paracetamol 650', on_hand: 0, expired_qty: 50 });
            expect(item.batches.map((b: any) => b.batch_no)).toEqual(['OLD']);
        });

        it('adjusts with a reason, never below zero, and only dispenses finished visits', () => {
            const a: any = service.receiveStock({ medicine_name: 'ORS', batch_no: 'O1', expiry_date: isoIn(100), qty: 3, mrp: 20 }, 30);
            expect(() => service.adjustStock({ batch_id: a.id, qty_delta: -1 }, 30)).toThrow('reason');
            expect(() => service.adjustStock({ batch_id: a.id, qty_delta: -4, reason: 'Damaged' }, 30)).toThrow('Only 3');
            expect(service.adjustStock({ batch_id: a.id, qty_delta: -1, reason: 'Damaged' }, 30).qty_on_hand).toBe(2);
            const q: any = queuePatient(2);
            const enc = service.beginConsultation({ patientId: 2, queueEntryId: Number(q.lastInsertRowid), startRequestId: 'rx-open' }, 10);
            expect(() => service.dispenseVisit({ visitId: enc.id, lines: [{ medicine: 'ORS', qty: 1 }] }, 30)).toThrow('Finish');
        });
    });

    describe('Track D: review follow-ups', () => {
        it('prefers queue-linked vitals over newer same-day readings for alerts', () => {
            const added = service.addToQueue(1, { urgency: 'routine', priority: 1 }, 20);
            const queueId = Number(added.lastInsertRowid);

            service.saveVitals({
                patient_id: 1,
                queue_entry_id: queueId,
                systolic_bp: 120,
                diastolic_bp: 80,
                pulse: 72,
                temperature: 98.6
            }, 20);
            // Unrelated same-day measurement (no queue link, higher id) must not win.
            db.prepare(`INSERT INTO vitals (patient_id, queue_entry_id, systolic_bp, diastolic_bp, pulse, temperature, status, effective_time)
                VALUES (1, NULL, 190, 120, 130, 104, 'final', datetime('now'))`).run();

            const queue = service.getQueue();
            expect(queue[0].has_abnormal_vitals).toBe(false);
            expect(queue[0].vitals_alerts).toHaveLength(0);
        });

        it('excludes entered-in-error vitals from queue alerts', () => {
            const added = service.addToQueue(1, { urgency: 'routine', priority: 1 }, 20);
            const queueId = Number(added.lastInsertRowid);

            db.prepare(`INSERT INTO vitals (patient_id, queue_entry_id, systolic_bp, diastolic_bp, status)
                VALUES (1, ?, 200, 130, 'entered-in-error')`).run(queueId);

            const queue = service.getQueue();
            expect(queue[0].has_abnormal_vitals).toBe(false);
            expect(queue[0].vitals_alerts).toHaveLength(0);
        });

        it('flags high criticality as life-threatening even with moderate severity', () => {
            service.saveAllergy({
                patient_id: 1,
                substance: 'Peanuts',
                criticality: 'high',
                severity: 'moderate',
                status: 'active'
            }, 10);

            const safety = service.getPatientSafetyContext(1);
            expect(safety.has_life_threatening_allergies).toBe(true);
        });

        it('refreshes the active regimen when a later prescription changes the dose', () => {
            const q1 = service.addToQueue(1, 1, 20);
            const enc1 = service.beginConsultation(
                { patientId: 1, queueEntryId: Number(q1.lastInsertRowid), startRequestId: 'rx-1' }, 10);
            service.completeConsultation({
                encounterId: enc1.id,
                visit: { diagnosis: 'DM', prescription: [{ medicine: 'Metformin', form: 'Tab', route: 'Oral', dosage: '500mg', frequency: '1-0-1', duration: 'until review' }] }
            }, 10);

            const q2 = service.addToQueue(1, 1, 20);
            const enc2 = service.beginConsultation(
                { patientId: 1, queueEntryId: Number(q2.lastInsertRowid), startRequestId: 'rx-2' }, 10);
            service.completeConsultation({
                encounterId: enc2.id,
                visit: { diagnosis: 'DM review', prescription: [{ medicine: 'Metformin', form: 'Tab', route: 'Oral', dosage: '1000mg', frequency: '1-0-1', duration: 'until review' }] }
            }, 10);

            const meds = service.getMedications(1).filter((m: any) => m.status === 'active');
            expect(meds).toHaveLength(1);
            expect(meds[0].dosage).toBe('1000mg');
        });

        it('rejects unknown urgency tiers at check-in and reassessment', () => {
            expect(() => service.addToQueue(1, { urgency: 'critical' } as any, 20))
                .toThrow('Unknown urgency tier');
            const added = service.addToQueue(1, { urgency: 'routine', priority: 1 }, 20);
            const queueId = Number(added.lastInsertRowid);
            expect(() => service.reassessQueueTriage(queueId, 'emergent', 'Typo tier', 10))
                .toThrow('Unknown urgency tier');
        });

        it('migration v12 repairs legacy emergency mapping and trims clinical mutation grants', async () => {
            const { MIGRATIONS } = await import('../schema/migrations');
            const v12 = MIGRATIONS.find((m: any) => m.version === 12);
            expect(v12).toBeTruthy();

            db.prepare(`INSERT INTO patient_queue (patient_id, priority, urgency, triaged_at)
                VALUES (1, 2, 'priority', NULL)`).run();
            db.prepare(`INSERT OR REPLACE INTO roles (name, permissions) VALUES ('nurse', ?)`)
                .run(JSON.stringify(['getAllergies', 'saveAllergy', 'deleteAllergy', 'getQueue']));
            db.prepare(`INSERT OR REPLACE INTO roles (name, permissions) VALUES ('doctor', ?)`)
                .run(JSON.stringify(['getAllergies', 'saveAllergy', 'deleteAllergy']));

            v12.up(db);

            const row = db.prepare(`SELECT urgency FROM patient_queue WHERE triaged_at IS NULL`).get() as any;
            expect(row.urgency).toBe('urgent');
            const nurse = JSON.parse((db.prepare(`SELECT permissions FROM roles WHERE name = 'nurse'`).get() as any).permissions);
            expect(nurse).not.toContain('saveAllergy');
            expect(nurse).not.toContain('deleteAllergy');
            expect(nurse).toContain('getAllergies');
            expect(nurse).toContain('getQueue');
            const doctor = JSON.parse((db.prepare(`SELECT permissions FROM roles WHERE name = 'doctor'`).get() as any).permissions);
            expect(doctor).toContain('saveAllergy');
        });

        it('numbers Scan & Share tokens daily and expires them', () => {
            const first: any = service.receiveAbhaShare({ name: 'Ramesh', abhaAddress: 'ramesh@sbx' }, 20);
            const second: any = service.receiveAbhaShare({ name: 'Sita', abhaAddress: 'sita@sbx' }, 20);
            expect(second.token_no).toBe(first.token_no + 1);
            expect(first.status).toBe('pending');

            expect(() => service.receiveAbhaShare({ abhaAddress: 'nobody@sbx' }, 20))
                .toThrow('patient name');

            // Backdate the first token past expiry: it sweeps to expired.
            db.prepare(`UPDATE abdm_share_tokens SET expires_at = datetime('now', '-1 minute') WHERE id = ?`)
                .run(first.id);
            const pending = service.getPendingShareTokens() as any[];
            expect(pending.map((t) => t.id)).not.toContain(first.id);
            expect(pending.map((t) => t.id)).toContain(second.id);
            expect(db.prepare(`SELECT status FROM abdm_share_tokens WHERE id = ?`).get(first.id).status)
                .toBe('expired');
        });

        it('accepts a token once and links patients by health ID', () => {
            const token: any = service.receiveAbhaShare({ name: 'Ramesh', abhaAddress: 'ramesh@sbx' }, 20);
            db.prepare(`INSERT INTO patients (uuid, name, mobile, age, gender, abha_address)
                VALUES ('p-abha', 'Ramesh Kumar', '9876543210', 42, 'Male', 'RAMESH@sbx')`).run();

            const found = service.findPatientByAbhaAddress('ramesh@sbx');
            expect(found?.name).toBe('Ramesh Kumar');

            const accepted: any = service.acceptShareToken(token.id, 20);
            expect(accepted.status).toBe('accepted');
            expect(() => service.acceptShareToken(token.id, 20)).toThrow('already handled');
            expect(service.findPatientByAbhaAddress('  ')).toBeNull();
        });

        it('persists health ID links through patient save', () => {
            const created: any = service.savePatient({
                name: 'Sita', mobile: '9876500001', age: 30, gender: 'Female',
                abha_address: 'sita@sbx', abha_name: 'Sita Devi'
            });
            const id = Number(created.lastInsertRowid);
            expect(service.findPatientByAbhaAddress('SITA@sbx')?.id).toBe(id);

            service.savePatient({ id, name: 'Sita Rao' });
            expect(service.findPatientByAbhaAddress('SITA@sbx')?.id).toBe(id);

            service.linkAbhaAddress(id, { abhaAddress: null, abhaName: null }, 10);
            expect(service.findPatientByAbhaAddress('sita@sbx')).toBeNull();
        });

        it('keeps the chart identifier list in step with the health ID link', () => {
            const id = Number((service.savePatient({ name: 'Mala', mobile: '9876500002', age: 40, gender: 'Female' }) as any).lastInsertRowid);
            const listed = () => (service.getIdentifiers(id) as any[])
                .filter(i => i.system.startsWith('abha')).map(i => `${i.system}:${i.value}`).sort();

            service.linkAbhaAddress(id, { abhaAddress: 'Mala@sbx', abhaNumber: '91123456789012' }, 10);
            expect(listed()).toEqual(['abha-address:mala@sbx', 'abha-number:91-1234-5678-9012']);
            expect((service.getPatientById(id) as any).abha_number).toBe('91-1234-5678-9012');

            service.linkAbhaAddress(id, { abhaAddress: 'mala.new@sbx' }, 10);
            expect(listed()).toEqual(['abha-address:mala.new@sbx', 'abha-number:91-1234-5678-9012']);

            const other = Number((service.savePatient({ name: 'Ravi', mobile: '9876500003', age: 50, gender: 'Male' }) as any).lastInsertRowid);
            expect(() => service.linkAbhaAddress(other, { abhaAddress: 'ravi@sbx', abhaNumber: '91-1234-5678-9012' }, 10))
                .toThrow('ABHA number is already linked');
            expect((service.getPatientById(other) as any).abha_address).toBeNull();

            service.linkAbhaAddress(id, { abhaAddress: null, abhaName: null }, 10);
            expect(listed()).toEqual([]);
            expect((service.getPatientById(id) as any).abha_number).toBeNull();
        });

        it('lists an ABHA number and address typed on the patient form, and keeps an ABDM number editable', () => {
            const id = Number((service.savePatient({
                name: 'Kala', mobile: '9876500004', age: 33, gender: 'Female',
                abha_address: 'Kala@sbx', abha_number: '91-7777-8888-9999'
            }) as any).lastInsertRowid);
            const listed = () => (service.getIdentifiers(id) as any[])
                .filter(i => i.system.startsWith('abha')).map(i => i.value).sort();
            expect(listed()).toEqual(['91-7777-8888-9999', 'kala@sbx']);

            // A number ABDM issued that fails the desk checksum must not block later edits.
            service.linkAbhaAddress(id, { abhaAddress: 'kala@sbx', abhaNumber: '91-1111-2222-3333' }, 10);
            expect(listed()).toEqual(['91-1111-2222-3333', 'kala@sbx']);
            expect(() => service.savePatient({ id, name: 'Kala R', abha_number: '91-1111-2222-3333' })).not.toThrow();
            expect(listed()).toEqual(['91-1111-2222-3333', 'kala@sbx']);
        });

        it('migration v63 lists health IDs linked before the list followed them', async () => {
            const { MIGRATIONS } = await import('../schema/migrations');
            db.prepare(`INSERT INTO patients (uuid, name, abha_address, abha_number) VALUES ('p-old', 'Linked', 'Old.Link@sbx', '91-0000-1111-2222')`).run();
            const v63 = MIGRATIONS.find((m: any) => m.version === 63)!;
            v63.up(db);
            v63.up(db);
            const rows = db.prepare(`SELECT system, value FROM patient_identifiers i JOIN patients p ON p.id = i.patient_id
                WHERE p.uuid = 'p-old' ORDER BY system`).all();
            expect(rows).toEqual([
                { system: 'abha-address', value: 'old.link@sbx' },
                { system: 'abha-number', value: '91-0000-1111-2222' }
            ]);
        });

        it('rejects oversized or malformed share payloads', () => {
            expect(() => service.receiveAbhaShare({ name: 'x'.repeat(201) }, 20))
                .toThrow('too long');
            expect(() => service.receiveAbhaShare({ name: 'Ramesh', abhaAddress: 'not-an-id' }, 20))
                .toThrow('looks invalid');
        });

        it('migration v17 reconciles duplicate links keeping the earliest record', async () => {
            const { MIGRATIONS } = await import('../schema/migrations');
            const v17 = MIGRATIONS.find((m: any) => m.version === 17);
            expect(v17).toBeTruthy();

            db.prepare(`DROP INDEX IF EXISTS idx_patients_abha_unique`).run();
            db.prepare(`INSERT INTO patients (uuid, name, abha_address) VALUES ('p-d1', 'Old', 'dup@sbx')`).run();
            db.prepare(`INSERT INTO patients (uuid, name, abha_address) VALUES ('p-d2', 'New', 'DUP@sbx')`).run();
            v17.up(db);

            const rows = db.prepare(`SELECT id, abha_address FROM patients WHERE name IN ('Old', 'New') ORDER BY id`).all() as any[];
            expect(rows[0].abha_address).toBe('dup@sbx');
            expect(rows[1].abha_address).toBeNull();
            expect(() => service.linkAbhaAddress(rows[1].id, { abhaAddress: 'dup@sbx' }, 10))
                .toThrow('already linked');
        });

        it('keeps no callback password: callbacks arrive sealed through the relay', () => {
            service.saveSettings({ clinic_name: 'Test Clinic', abdm_callback_secret: 's3cret-shared-token' });
            const row: any = db.prepare('SELECT abdm_callback_secret FROM settings LIMIT 1').get();
            expect((service.getSettings() as any).clinic_name).toBe('Test Clinic');
            expect(row.abdm_callback_secret).toBeNull();
        });

        it('persists backup schedules through the settings whitelist', () => {
            service.saveSettings({ backup_schedule: '02:30', cloud_backup_schedule: '03:45' });
            const settings: any = service.getSettings();
            expect(settings.backup_schedule).toBe('02:30');
            expect(settings.cloud_backup_schedule).toBe('03:45');
        });

        it('preserves per-doctor registry IDs across unrelated edits', async () => {
            await service.saveUser({
                username: 'drhpr', password: 'Password1!', role: 'doctor',
                name: 'Dr. HPR', license_number: 'MED-HPR-1', abdm_hpr_id: 'HPR-DOC-1'
            }, 99);
            const doctors = service.getDoctors() as any[];
            const match = doctors.find((d) => d.username === 'drhpr');
            expect(match?.abdm_hpr_id).toBe('HPR-DOC-1');

            // An edit payload without the field must not wipe the stored ID.
            await service.saveUser({ id: match.id, username: 'drhpr', role: 'doctor', name: 'Dr. HPR Updated' }, 99);
            const reloaded = (service.getDoctors() as any[]).find((d) => d.username === 'drhpr');
            expect(reloaded?.abdm_hpr_id).toBe('HPR-DOC-1');
            expect(reloaded?.name).toBe('Dr. HPR Updated');
        });

        it('checks in a token atomically: claim, match-or-create, and queue together', () => {
            db.prepare(`INSERT INTO patients (uuid, name, mobile, age, gender, abha_address)
                VALUES ('p-atomic', 'Ramesh Kumar', '9876543210', 42, 'Male', 'ramesh@sbx')`).run();
            const token: any = service.receiveAbhaShare({ name: 'Ramesh', abhaAddress: 'ramesh@sbx' }, 20);

            const result: any = service.acceptShareTokenAndCheckIn(token.id, 20);

            expect(result.outcome).toBe('checked-in');
            expect(db.prepare(`SELECT status FROM abdm_share_tokens WHERE id = ?`).get(token.id).status)
                .toBe('accepted');
            expect(db.prepare(`SELECT status FROM patient_queue WHERE patient_id =
                (SELECT id FROM patients WHERE abha_address = 'ramesh@sbx')`).get().status)
                .toBe('waiting');
        });

        it('leaves the token pending when demographics are incomplete', () => {
            const token: any = service.receiveAbhaShare({ name: 'NoMobile' }, 20);

            const result: any = service.acceptShareTokenAndCheckIn(token.id, 20);

            expect(result.outcome).toBe('incomplete');
            expect(result.patientId).toBeGreaterThan(0);
            expect(db.prepare(`SELECT status FROM abdm_share_tokens WHERE id = ?`).get(token.id).status)
                .toBe('pending');
            expect(db.prepare(`SELECT count(*) AS n FROM patient_queue WHERE patient_id = ?`)
                .get(result.patientId).n).toBe(0);
        });

        it('rejects a second accept without duplicating patients or queue rows', () => {
            const token: any = service.receiveAbhaShare(
                { name: 'Sita', mobile: '9876500001', age: 30, gender: 'Female' }, 20);
            const first: any = service.acceptShareTokenAndCheckIn(token.id, 20);
            expect(first.outcome).toBe('checked-in');

            expect(() => service.acceptShareTokenAndCheckIn(token.id, 20)).toThrow('already handled');
            expect(db.prepare(`SELECT count(*) AS n FROM patients WHERE name = 'Sita'`).get().n).toBe(1);
            expect(db.prepare(`SELECT count(*) AS n FROM patient_queue WHERE patient_id = ?`)
                .get(first.patientId).n).toBe(1);
        });

        it('saves the ABHA number a patient shares, and matches the chart by it', () => {
            const share = (extra: object) => service.receiveAbhaShare(
                { name: 'Meera', mobile: '9876500002', age: 30, gender: 'Female', abhaNumber: '91-1111-2222-3337', ...extra }, 20) as any;
            const first: any = service.acceptShareTokenAndCheckIn(share({}).id, 20);
            expect((service.getPatientById(first.patientId) as any).abha_number).toBe('91-1111-2222-3337');
            const second: any = service.acceptShareTokenAndCheckIn(share({ abhaAddress: 'meera@sbx' }).id, 20);
            expect(second.patientId).toBe(first.patientId);
        });

        it('adds a shared ABHA number to the chart it matched by address', () => {
            const saved: any = service.savePatient(
                { name: 'Ravi', mobile: '9876500003', age: 50, gender: 'Male', abha_address: 'ravi@sbx' });
            const id = Number(saved.lastInsertRowid);
            const token: any = service.receiveAbhaShare(
                { name: 'Ravi', abhaAddress: 'ravi@sbx', abhaNumber: '91999988887777' }, 20);
            service.acceptShareTokenAndCheckIn(token.id, 20);
            expect((service.getPatientById(id) as any).abha_number).toBe('91-9999-8888-7777');
            expect(service.getIdentifiers(id)).toContainEqual(
                expect.objectContaining({ system: 'abha-number', value: '91-9999-8888-7777' }));
        });

        it('still checks in when the shared ABHA number is malformed', () => {
            const token: any = service.receiveAbhaShare(
                { name: 'Anu', mobile: '9876500004', age: 20, gender: 'Female', abhaNumber: '123' }, 20);
            expect((service.acceptShareTokenAndCheckIn(token.id, 20) as any).outcome).toBe('checked-in');
        });

        it('assigns yearly care context references to encounters', () => {
            const year = new Date().getFullYear();
            const q1 = queuePatient(1);
            const enc1 = service.beginConsultation(
                { patientId: 1, queueEntryId: Number(q1.lastInsertRowid), startRequestId: 'cc-1' }, 10);
            expect(enc1.care_context_ref).toBe(`OP-${year}-0001`);

            service.completeConsultation({ encounterId: enc1.id, visit: { diagnosis: 'Done' } }, 10);
            const q2 = queuePatient(2);
            const enc2 = service.beginConsultation(
                { patientId: 2, queueEntryId: Number(q2.lastInsertRowid), startRequestId: 'cc-2' }, 10);
            expect(enc2.care_context_ref).toBe(`OP-${year}-0002`);
        });

        it('never reuses a care context reference after encounter deletion', () => {
            const year = new Date().getFullYear();
            const q1 = queuePatient(1);
            const enc1 = service.beginConsultation(
                { patientId: 1, queueEntryId: Number(q1.lastInsertRowid), startRequestId: 'cc-del-1' }, 10);
            expect(enc1.care_context_ref).toBe(`OP-${year}-0001`);

            service.completeConsultation({ encounterId: enc1.id, visit: { diagnosis: 'Done' } }, 10);
            service.deleteVisit(enc1.id);

            const q2 = queuePatient(2);
            const enc2 = service.beginConsultation(
                { patientId: 2, queueEntryId: Number(q2.lastInsertRowid), startRequestId: 'cc-del-2' }, 10);
            expect(enc2.care_context_ref).toBe(`OP-${year}-0002`);
        });

        it('queues gateway callbacks and acknowledges them once', async () => {
            const row: any = service.receiveInboxCallback('consent-request', { requestId: 'r-1' }, 20);
            expect(row.status).toBe('pending');

            expect(() => service.receiveInboxCallback('  ', {}, 20)).toThrow('kind is required');
            expect(() => service.receiveInboxCallback('x', 'y'.repeat(9000), 20)).toThrow('too large');

            const pending = service.getPendingInbox() as any[];
            expect(pending.map((r) => r.id)).toContain(row.id);

            const acked: any = service.ackInbox(row.id, 20);
            expect(acked.status).toBe('handled');
            expect(() => service.ackInbox(row.id, 20)).toThrow('already handled');
            expect((service.getPendingInbox() as any[]).map((r) => r.id)).not.toContain(row.id);
        });

        it('dedupes retried callbacks by request id', () => {
            const first: any = service.receiveInboxCallback('consent-granted', { requestId: 'dup-1' }, 20);
            const second: any = service.receiveInboxCallback('consent-granted', { requestId: 'dup-1' }, 20);
            expect(second.id).toBe(first.id);
            // Different kinds are independent deliveries.
            const other: any = service.receiveInboxCallback('data-ready', { requestId: 'dup-1' }, 20);
            expect(other.id).not.toBe(first.id);
        });

        it('tracks HIU consent requests through grant to cached records', async () => {
            expect(() => service.createConsentRequest({
                abhaAddress: '', hiTypes: ['Prescription']
            }, 10)).toThrow('Health ID is required');
            expect(() => service.createConsentRequest({
                abhaAddress: 'asha@sbx', hiTypes: []
            }, 10)).toThrow('health information type');

            const row: any = service.createConsentRequest({
                patientId: 1, abhaAddress: 'asha@sbx',
                hiTypes: ['DiagnosticReport', 'Prescription'],
                dateFrom: '2026-01-01', gatewayRequestId: 'gw-1'
            }, 10);
            expect(row.status).toBe('requested');
            expect(JSON.parse(row.hi_types)).toEqual(['DiagnosticReport', 'Prescription']);

            expect(() => service.updateConsentStatus(row.id, 'maybe', null, 10)).toThrow('Unknown consent status');
            const granted: any = service.updateConsentStatus(row.id, 'granted', 'handle-9', 10);
            expect(granted.status).toBe('granted');
            expect(granted.consent_handle).toBe('handle-9');
            expect(service.getConsentByRequestId('gw-1').id).toBe(row.id);
            expect(service.getConsents(1).map((r: any) => r.id)).toContain(row.id);

            expect(() => service.storeFetchedRecord({ bundleJson: '' }, 10)).toThrow('bundle is required');
            expect(() => service.storeFetchedRecord({ bundleJson: 'not-json' }, 10)).toThrow();
            const cached: any = service.storeFetchedRecord({
                consentId: row.id, patientId: 1,
                bundleJson: JSON.stringify({ resourceType: 'Bundle' }),
                expiresAt: '2099-01-01 00:00:00'
            }, 10);
            expect(cached.status).toBe('cached');
            expect(service.getFetchedRecords(1).map((r: any) => r.id)).toContain(cached.id);

            const stale: any = service.storeFetchedRecord({
                consentId: row.id, patientId: 1,
                bundleJson: JSON.stringify({ resourceType: 'Bundle', marker: 'stale' }),
                expiresAt: '2000-01-01 00:00:00'
            }, 10);
            expect(service.getFetchedRecords(1).map((r: any) => r.id)).not.toContain(stale.id);
            expect(service.getFetchedRecords(1, true).map((r: any) => r.id)).toContain(stale.id);
            service.expireFetchedRecords();
            expect(db.prepare('SELECT status, bundle_json FROM abdm_fetched_records WHERE id = ?')
                .get(stale.id)).toMatchObject({ status: 'expired', bundle_json: '{"expired":true}' });
        });

        it('wipes the external-records cache on explicit request', () => {
            const cached: any = service.storeFetchedRecord({
                consentId: null, patientId: 2,
                bundleJson: JSON.stringify({ resourceType: 'Bundle' }),
                expiresAt: '2099-01-01 00:00:00'
            }, 10);
            expect(service.getFetchedRecords(2, true)).toHaveLength(1);
            service.clearFetchedRecords(2, 10);
            expect(service.getFetchedRecords(2, true)).toHaveLength(0);
        });

        it('imports outside medications through the allergy gate', () => {
            service.saveAllergy({
                patient_id: 2, substance: 'Penicillin',
                criticality: 'high', severity: 'severe', reaction: 'Anaphylaxis'
            }, 10);
            expect(() => service.importExternalMedication(2, {
                medicine_name: 'Penicillin-V', dosage: '250mg', frequency: '1-1-1'
            }, null, 10)).toThrow('conflicting with active allergy');
            expect(() => service.importExternalMedication(0, {
                medicine_name: 'Amlodipine'
            }, null, 10)).toThrow('patient_id is required');
            expect(() => service.importExternalMedication(2, {
                medicine_name: ''
            }, null, 10)).toThrow('medicine_name is required');

            const imported: any = service.importExternalMedication(2, {
                medicine_name: 'Penicillin-V', dosage: '250mg', frequency: '1-1-1'
            }, 'Clinician override after review', 10);
            expect(imported.medicine_name).toBe('Penicillin-V');
            expect(imported.notes).toContain('override');
            expect(service.getMedications(2).filter((m: any) => m.status === 'active')).toHaveLength(1);

            // Re-importing the same active medicine returns it without duplicating.
            const again: any = service.importExternalMedication(2, {
                medicine_name: 'penicillin-v'
            }, 'override', 10);
            expect(again.id).toBe(imported.id);
            expect(service.getMedications(2).filter((m: any) => m.status === 'active')).toHaveLength(1);

            const clean: any = service.importExternalMedication(2, {
                medicine_name: 'Amlodipine', dosage: '5mg', frequency: '1-0-0'
            }, null, 10);
            expect(clean.medicine_name).toBe('Amlodipine');
        });

        it('writes both HIU keypair halves atomically', () => {
            service.saveHiuKeypair('PUBKEY', 'WRAPPED');
            const settings: any = service.getSettings();
            expect(settings.abdm_hiu_public_key).toBe('PUBKEY');
            expect(service.getHiuPrivateProtected()).toBe('WRAPPED');
        });

        it('manages per-user permission overrides with mandatory reasons', () => {
            expect(() => service.setUserOverride({ userId: 20, action: 'updateQueueStatus', effect: 'maybe', reason: 'x' }, 99))
                .toThrow('Unknown override effect');
            expect(() => service.setUserOverride({ userId: 20, action: 'updateQueueStatus', effect: 'allow', reason: '  ' }, 99))
                .toThrow('reason is required');
            expect(() => service.setUserOverride({ userId: 999, action: 'updateQueueStatus', effect: 'allow', reason: 'x' }, 99))
                .toThrow('User not found');
            const row: any = service.setUserOverride({
                userId: 20, action: 'updateQueueStatus', effect: 'allow', reason: 'Covers front desk Tuesdays'
            }, 99);
            expect(row.effect).toBe('allow');
            expect(service.getUserOverrides(20).map((r: any) => r.action)).toEqual(['updateQueueStatus']);
            const updated: any = service.setUserOverride({
                userId: 20, action: 'updateQueueStatus', effect: 'forbid', reason: 'Revoked'
            }, 99);
            expect(updated.effect).toBe('forbid');
            expect(service.getUserOverrides(20)).toHaveLength(1);
            // The CONFLICT/DO UPDATE path must audit the override's actual id,
            // not a stale lastInsertRowid from an unrelated prior insert.
            const audits: any[] = service.getAuditLogs(5);
            const upsert = audits.find((a: any) =>
                a.action === 'UPSERT' && a.table_name === 'user_permission_overrides');
            expect(upsert.record_id).toBe(updated.id);
            service.deleteUserOverride(20, 'updateQueueStatus', 99);
            expect(service.getUserOverrides(20)).toEqual([]);
            // DELETE audits the override row id, never the user id.
            const afterDelete: any[] = service.getAuditLogs(5);
            const del = afterDelete.find((a: any) =>
                a.action === 'DELETE' && a.table_name === 'user_permission_overrides');
            expect(del.record_id).toBe(updated.id);
            service.deleteUserOverride(20, 'updateQueueStatus', 99);
            expect(service.getUserOverrides(20)).toEqual([]);
        });

        it('protects built-in and assigned roles from deletion', () => {
            expect(() => service.deleteRole('admin', 99)).toThrow('Built-in');
            expect(() => service.deleteRole('Doctor', 99)).toThrow('Built-in');
            expect(() => service.saveRole('', [])).toThrow('required');
            expect(() => service.saveRole('x', [])).toThrow('2-40 chars');
            expect(() => service.saveRole('bad name!', [])).toThrow('2-40 chars');
            service.saveRole('Billing-Clerk', ['getDashboardStats']);
            expect(service.getAllRoles().map((r: any) => r.name)).toContain('billing-clerk');
            db.prepare("UPDATE users SET role = 'billing-clerk' WHERE id = 20").run();
            expect(() => service.deleteRole('billing-clerk', 99)).toThrow('still assigned');
            db.prepare("UPDATE users SET role = 'nurse' WHERE id = 20").run();
            expect(() => service.deleteRole('billing-clerk', 99)).not.toThrow();
            expect(service.getAllRoles().map((r: any) => r.name)).not.toContain('billing-clerk');
        });

        it('seeds and clears a demo clinic without touching real data', () => {            expect(service.getDemoSeedState().seeded).toBe(false);
            expect(() => service.clearDemoData(99)).toThrow('No demo data');
            // Real patients present: refuse rather than mingle.
            expect(() => service.seedDemoData(99)).toThrow('already has patients');
            db.prepare('DELETE FROM patients').run();

            const state: any = service.seedDemoData(99);
            expect(state.seeded).toBe(true);
            expect(state.patientIds).toHaveLength(160);
            expect(service.getDemoSeedState().seeded).toBe(true);
            expect(() => service.seedDemoData(99)).toThrow('already loaded');
            const count = (sql: string) => Number((db.prepare(sql).get() as any).n);
            const filled = ['visits', 'vitals', 'prescription_items', 'invoices', 'payments', 'lab_results',
                'follow_ups', 'appointments', 'patient_conditions', 'patient_medications', 'patient_allergies', 'stock_batches'];
            for (const table of filled) {
                expect(count(`SELECT COUNT(*) AS n FROM ${table}`), table).toBeGreaterThan(5);
            }
            expect(count("SELECT COUNT(*) AS n FROM patient_queue WHERE status = 'waiting'")).toBe(7);
            expect(count("SELECT COUNT(*) AS n FROM patient_queue WHERE status = 'completed'")).toBe(8);
            // Numbers no real phone has, and no invoice series of the clinic's own used up.
            expect(count("SELECT COUNT(*) AS n FROM patients WHERE mobile NOT LIKE '5%'")).toBe(0);
            expect(count("SELECT COUNT(*) AS n FROM invoices WHERE number NOT LIKE 'DEMO-%'")).toBe(0);
            expect(service.getQueueBoard().waiting).toHaveLength(7);

            // A hand-deleted demo row must not break cleanup.
            db.prepare('DELETE FROM patient_allergies WHERE patient_id = ?').run(state.patientIds[0]);
            db.prepare('DELETE FROM patient_conditions').run();
            const cleared: any = service.clearDemoData(99);
            expect(cleared.seeded).toBe(false);
            expect(service.getDemoSeedState().seeded).toBe(false);
            for (const table of [...filled, 'patients', 'patient_queue', 'prescriptions', 'invoice_items',
                'lab_orders', 'stock_moves', 'stock_reorder_levels', 'appointment_history']) {
                expect(count(`SELECT COUNT(*) AS n FROM ${table}`), table).toBe(0);
            }
            // Loading again works after removing.
            expect(service.seedDemoData(99).seeded).toBe(true);
        });

        it('assigns immutable clinic MRNs on registration', () => {
            db.prepare('DELETE FROM patients').run();
            const a: any = service.savePatient({ name: 'Asha', mobile: '9000000001', age: 30, gender: 'Female' });
            const b: any = service.savePatient({ name: 'Bala', mobile: '9000000002', age: 40, gender: 'Male' });
            const rowA = service.getPatientById(Number(a.lastInsertRowid));
            const rowB = service.getPatientById(Number(b.lastInsertRowid));
            expect(rowA.mrn).toMatch(/^ND-\d{6,}$/);
            expect(rowB.mrn).toMatch(/^ND-\d{6,}$/);
            expect(rowA.mrn).not.toBe(rowB.mrn);
            // Custom MRN respected once, then protected from reuse and rewrite.
            const c: any = service.savePatient({
                name: 'Cena', mobile: '9000000003', age: 25, gender: 'Other', mrn: 'ND-000001'
            });
            expect(service.getPatientById(Number(c.lastInsertRowid)).mrn).toBe('ND-000001');
            expect(() => service.savePatient({
                name: 'Bad Format', mobile: '9000000005', age: 20, gender: 'Male', mrn: 'not an mrn!'
            })).toThrow('must look like');
            expect(() => service.savePatient({
                name: 'Dup', mobile: '9000000004', age: 20, gender: 'Male', mrn: 'ND-000001'
            })).toThrow('already registered');
            service.savePatient({ id: rowA.id, name: 'Asha Updated', mrn: 'ND-999999' });
            expect(service.getPatientById(rowA.id).mrn).toBe(rowA.mrn);
        });

        it('rolls back the insert when a hand-picked MRN collides with auto-assignment', () => {            db.prepare('DELETE FROM patients').run();
            // Harness seeds ids 1-2, AUTOINCREMENT never reuses: claimant
            // takes id 3, so id 5's future MRN (ND-100005) is claimed by hand.
            service.savePatient({
                name: 'Claimant', mobile: '9000000021', age: 30, gender: 'Male', mrn: 'ND-100005'
            });
            const auto: any = service.savePatient({ name: 'Auto', mobile: '9000000022', age: 30, gender: 'Male' });
            expect(service.getPatientById(Number(auto.lastInsertRowid)).mrn).toBe('ND-100004');
            expect(() => service.savePatient({ name: 'Collision', mobile: '9000000023', age: 30, gender: 'Male' }))
                .toThrow('already registered');
            expect(db.prepare(`SELECT id FROM patients WHERE name = 'Collision'`).get()).toBeUndefined();
            expect(service.getPatients('')).toHaveLength(2);
        });

        it('re-mints MRNs for charts left behind by an interrupted registration', async () => {
            db.prepare(`INSERT INTO patients (name, mobile, age, gender) VALUES ('Orphan', '9000000031', 40, 'Male')`).run();
            const orphan = db.prepare(`SELECT id, mrn FROM patients WHERE name = 'Orphan'`).get() as any;
            expect(orphan.mrn).toBeNull();
            await service.migrate();
            const repaired = db.prepare(`SELECT mrn FROM patients WHERE id = ?`).get(orphan.id) as any;
            expect(repaired.mrn).toMatch(/^ND-\d{6,}$/);
        });

        it('requires an explicit gender on registration and preserves it on edit', () => {
            db.prepare('DELETE FROM patients').run();
            expect(() => service.savePatient({ name: 'No Gender', mobile: '9000000010', age: 30 }))
                .toThrow('Gender must be');
            expect(() => service.savePatient({ name: 'Bad Gender', mobile: '9000000011', age: 30, gender: 'X' }))
                .toThrow('Gender must be');
            const created: any = service.savePatient({
                name: 'Gendered', mobile: '9000000012', age: 30, gender: 'Female'
            });
            const id = Number(created.lastInsertRowid);
            service.savePatient({ id, name: 'Gendered Edit' });
            expect(service.getPatientById(id).gender).toBe('Female');
            expect(() => service.savePatient({ id, name: 'X', gender: '' })).toThrow('Gender must be');
        });

        it('warns on duplicate signals without equating shared phones', () => {
            db.prepare('DELETE FROM patients').run();
            const r1: any = service.savePatient({
                name: 'Ravi Kumar', mobile: '9888877771', age: 35, gender: 'Male', dob: '1990-05-01'
            });
            const r2: any = service.savePatient({
                name: 'Ravi Kumar', mobile: '9888877771', age: 7, gender: 'Male', dob: '2018-05-01'
            });
            const id1 = Number(r1.lastInsertRowid);
            const id2 = Number(r2.lastInsertRowid);
            // Same name + same phone, different DOB: father and son, not duplicates.
            const twins = service.findDuplicateCandidates({ name: 'Ravi Kumar', mobile: '9888877771', dob: '1990-05-01' });
            expect(twins.map((t: any) => t.patient.id).sort()).toEqual([id1, id2].sort());
            const father = twins.find((t: any) => t.patient.id === id1);
            expect(father.signals).toContain('name-dob');
            const son = twins.find((t: any) => t.patient.id === id2);
            expect(son.signals).toContain('phone-shared-possible');
            expect(son.signals).not.toContain('name-dob');
            // Exact MRN short-circuits to the top.
            const mrn = service.getPatientById(id2).mrn;
            const byMrn = service.findDuplicateCandidates({ name: 'Nobody', mrn });
            expect(byMrn).toHaveLength(1);
            expect(byMrn[0].score).toBe(100);
            // Merged-away charts stay out of results; self excluded.
            db.prepare('UPDATE patients SET merged_into = ? WHERE id = ?').run(id2, id2);
            const after = service.findDuplicateCandidates({ name: 'Ravi Kumar', mobile: '9888877771', dob: '1990-05-01', excludeId: id1 });
            expect(after.map((t: any) => t.patient.id)).not.toContain(id2);
            expect(after.map((t: any) => t.patient.id)).not.toContain(id1);
            expect(service.findDuplicateCandidates({})).toEqual([]);
        });

        describe('record lifecycle', () => {
            it('archives and restores charts with reasons', () => {
                db.prepare('DELETE FROM patients').run();
                const p: any = service.savePatient({ name: 'Archie', mobile: '9000000041', age: 50, gender: 'Male' });
                const id = Number(p.lastInsertRowid);
                expect(() => service.archivePatient(id, '', 99)).toThrow('reason is required');
                const archived: any = service.archivePatient(id, 'Duplicate test chart', 99);
                expect(archived.active).toBe(0);
                expect(service.getPatients('Archie')).toEqual([]);
                expect(service.getPatients('Archie', true).map((r: any) => r.id)).toContain(id);
                expect(service.getDashboardStats().totalPatients).toBe(0);
                const archivedList: any[] = service.getArchivedPatients();
                expect(archivedList.map((r: any) => r.id)).toContain(id);
                const restored: any = service.unarchivePatient(id, 99);
                expect(restored.active).toBe(1);
                expect(service.getPatients('Archie')).toHaveLength(1);
            });

            it('refuses archiving with an active encounter', () => {
                db.prepare('DELETE FROM patients').run();
                const p: any = service.savePatient({ name: 'Busy', mobile: '9000000042', age: 40, gender: 'Female' });
                const id = Number(p.lastInsertRowid);
                db.prepare(`INSERT INTO visits (patient_id, status) VALUES (?, 'in-progress')`).run(id);
                expect(() => service.archivePatient(id, 'Test', 99)).toThrow('active encounter');
                expect(() => service.archivePatient(424242, 'Test', 99)).toThrow('not found');
            });

            it('marks visits entered-in-error instead of deleting', () => {
                db.prepare('DELETE FROM patients').run();
                const p: any = service.savePatient({ name: 'Visit Ed', mobile: '9000000043', age: 30, gender: 'Other' });
                const pid = Number(p.lastInsertRowid);
                db.prepare(`INSERT INTO visits (patient_id, status) VALUES (?, 'finished')`).run(pid);
                const visit = db.prepare('SELECT id FROM visits WHERE patient_id = ?').get(pid) as any;
                expect(() => service.markVisitEnteredInError(visit.id, '', 99)).toThrow('reason is required');
                const marked: any = service.markVisitEnteredInError(visit.id, 'Wrong patient selected', 99);
                expect(marked.status).toBe('entered-in-error');
                expect(marked.correction_reason).toBe('Wrong patient selected');
                const audits: any[] = service.getAuditLogs(5);
                expect(audits.find((a: any) => a.action === 'ENTERED_IN_ERROR')?.record_id).toBe(visit.id);
            });

            it('removes queue entries as terminal rows preserving triage history', () => {
                db.prepare('DELETE FROM patients').run();
                const p: any = service.savePatient({ name: 'Queued', mobile: '9000000044', age: 33, gender: 'Male' });
                const pid = Number(p.lastInsertRowid);
                const queued: any = service.addToQueue(pid, 1, 99);
                const qid = Number(queued.lastInsertRowid ?? queued.id);
                service.reassessQueueTriage(qid, 'urgent', 'Demo', 99);
                service.removeFromQueue(qid, 99, 'Patient left');
                const row = db.prepare('SELECT status FROM patient_queue WHERE id = ?').get(qid) as any;
                expect(row.status).toBe('removed');
                expect(service.getQueue().map((q: any) => q.id)).not.toContain(qid);
                expect(() => service.updateQueueStatus(qid, 'waiting', 99)).toThrow('removed');
                const history = db.prepare('SELECT COUNT(*) as count FROM queue_triage_history WHERE queue_id = ?')
                    .get(qid) as any;
                expect(Number(history.count)).toBeGreaterThan(0);
            });

            it('deactivates staff and purges only dependency-free accounts', async () => {                await service.saveUser({ username: 'temproot', password: 'Password1!', role: 'receptionist', name: 'Temp' }, 99);
                const temp = service.getUsers().find((u: any) => u.username === 'temproot');
                await service.saveUser({ username: 'author', password: 'Password1!', role: 'doctor', name: 'Author',
                    specialty: 'General', license_number: 'LIC-1' }, 99);
                const author = service.getUsers().find((u: any) => u.username === 'author');
                expect(() => service.deleteUser(author.id, author.id)).toThrow('own account');
                expect(() => service.deleteUser(99, 99)).toThrow('admin user');
                await service.deleteUser(temp.id, 99);
                expect(service.getUsers().find((u: any) => u.username === 'temproot').active).toBe(0);
                db.prepare(`INSERT INTO visits (patient_id, doctor_id, status) VALUES (1, ?, 'finished')`)
                    .run(author.id);
                expect(() => service.purgeUser(author.id, 99)).toThrow('Deactivate instead');
                await service.purgeUser(temp.id, 99);
                expect(service.getUsers().find((u: any) => u.username === 'temproot')).toBeUndefined();
                expect(() => service.purgeUser(424242, 99)).toThrow('not found');
            });

            it('blocks purge on triage and override attributions', async () => {
                await service.saveUser({ username: 'triageop', password: 'Password1!', role: 'nurse', name: 'Tri' }, 99);
                const op = service.getUsers().find((u: any) => u.username === 'triageop');
                db.prepare('DELETE FROM patients').run();
                const p: any = service.savePatient({ name: 'Q Patient', mobile: '9000000051', age: 30, gender: 'Male' });
                const pid = Number(p.lastInsertRowid);
                const queued: any = service.addToQueue(pid, 1, op.id);
                db.prepare('UPDATE patient_queue SET triage_assessor_id = ? WHERE id = ?')
                    .run(op.id, Number(queued.lastInsertRowid ?? queued.id));
                expect(() => service.purgeUser(op.id, 99)).toThrow('triage');
                // Triage history is append-only (changed_by NOT NULL): only
                // removing the episode itself clears the attribution.
                const qid = Number(queued.lastInsertRowid ?? queued.id);
                db.prepare('DELETE FROM queue_triage_history WHERE queue_id = ?').run(qid);
                db.prepare('DELETE FROM patient_queue WHERE id = ?').run(qid);
                await service.purgeUser(op.id, 99);
                expect(service.getUsers().find((u: any) => u.username === 'triageop')).toBeUndefined();
            });

            it('rejects clinical entered-in-error for missing records', () => {
                expect(() => service.deleteAllergy(424242, 99, 'oops')).toThrow('not found');
                expect(() => service.deleteCondition(424242, 99, 'oops')).toThrow('not found');
                expect(() => service.deleteMedication(424242, 99, 'oops')).toThrow('not found');
            });

            it('marks clinical records entered-in-error with audit reasons', () => {
                db.prepare('DELETE FROM patients').run();
                const p: any = service.savePatient({ name: 'Clinical', mobile: '9000000045', age: 44, gender: 'Female' });
                const pid = Number(p.lastInsertRowid);
                const allergy = db.prepare(`INSERT INTO patient_allergies (patient_id, substance, severity, status)
                    VALUES (?, 'Penicillin', 'high', 'active')`).run(pid);
                service.deleteAllergy(Number(allergy.lastInsertRowid), 99, 'Not an allergy — side effect');
                const kept = db.prepare('SELECT status FROM patient_allergies WHERE id = ?')
                    .get(Number(allergy.lastInsertRowid)) as any;
                expect(kept.status).toBe('entered-in-error');
                expect(service.getPatientSafetyContext(pid).has_active_allergies).toBe(false);
            });
        });

        describe('billing ledger', () => {
            let visitId: number;
            beforeEach(() => {
                db.prepare('DELETE FROM patients').run();
                const p: any = service.savePatient({ name: 'Bill Payer', mobile: '9777777777', age: 45, gender: 'Male' });
                const pid = Number(p.lastInsertRowid);
                db.prepare(`INSERT INTO visits (patient_id, status) VALUES (?, 'finished')`).run(pid);
                visitId = Number((db.prepare('SELECT last_insert_rowid() as id').get() as any)?.id);
            });

            it('creates invoices with derived totals and auto consultation fee', () => {
                service.saveSettings({ consultation_fee: 200 });
                const invoice: any = service.createInvoice({
                    visitId, items: [{ description: 'X-ray', quantity: 1, rate: 350 }]
                }, 99);
                expect(invoice.number).toMatch(/^INV-\d{6,}$/);
                expect(invoice.status).toBe('unpaid');
                expect(invoice.items.map((i: any) => i.description)).toEqual(['Consultation fee', 'X-ray']);
                expect(invoice.subtotal).toBe(550);
                expect(invoice.total).toBe(550);
                expect(invoice.balance).toMatchObject({ total: 550, paid: 0, due: 550 });
                // The fee is already billed, so an empty second invoice has nothing to charge.
                expect(() => service.createInvoice({ visitId, items: [] }, 99)).toThrow('At least one charge line');
            });

            it('walks partial payments to paid and refuses overpayment', () => {
                const invoice: any = service.createInvoice({
                    visitId, items: [{ description: 'Dressing', quantity: 1, rate: 500 }]
                }, 99);
                const other: any = service.createInvoice({
                    visitId, items: [{ description: 'Bandage', quantity: 1, rate: 300 }]
                }, 99);
                const first: any = service.recordPayment({
                    invoiceId: invoice.id, amount: 200, method: 'cash', clientKey: 'pay-1'
                }, 99);
                expect(first.receipt_no).toMatch(/^RCP-\d{6,}$/);
                expect(service.getInvoice(invoice.id).status).toBe('partial');
                // Duplicate submit returns the same receipt, no double charge.
                const retry: any = service.recordPayment({
                    invoiceId: invoice.id, amount: 200, method: 'cash', clientKey: 'pay-1'
                }, 99);
                expect(retry.duplicate).toBe(true);
                expect(retry.receipt_no).toBe(first.receipt_no);
                expect(() => service.recordPayment({
                    invoiceId: other.id, amount: 50, method: 'cash', clientKey: 'pay-1'
                }, 99)).toThrow('already used on another invoice');
                expect(() => service.recordPayment({ invoiceId: invoice.id, amount: 400, method: 'upi' }, 99))
                    .toThrow('exceeds the amount due');
                service.recordPayment({ invoiceId: invoice.id, amount: 300, method: 'upi' }, 99);
                expect(service.getInvoice(invoice.id).status).toBe('paid');
                expect(() => service.recordPayment({ invoiceId: invoice.id, amount: 10, method: 'cash' }, 99))
                    .toThrow('exceeds the amount due');
            });

            it('refunds via reversal rows and blocks over-refund', () => {
                const invoice: any = service.createInvoice({
                    visitId, items: [{ description: 'Lab', quantity: 1, rate: 1000 }]
                }, 99);
                const payment: any = service.recordPayment({ invoiceId: invoice.id, amount: 1000, method: 'card' }, 99);
                expect(() => service.refundPayment({ paymentId: payment.id, amount: 100, reason: '' }, 99))
                    .toThrow('reason is required');
                const partial: any = service.refundPayment(
                    { paymentId: payment.id, amount: 400, reason: 'Duplicate charge line' }, 99);
                expect(partial.kind).toBe('reversal');
                expect(service.getInvoice(invoice.id).status).toBe('partial');
                expect(() => service.refundPayment(
                    { paymentId: payment.id, amount: 700, reason: 'Too much' }, 99))
                    .toThrow('exceeds the refundable');
                service.refundPayment({ paymentId: payment.id, reason: 'Full return' }, 99);
                const settled = service.getInvoice(invoice.id);
                expect(settled.status).toBe('refunded');
                // Original payment row untouched.
                expect(settled.payments.find((p: any) => p.id === payment.id).amount).toBe(1000);
            });

            it('voids only with reason and only when unreversed money is gone', () => {
                const invoice: any = service.createInvoice({
                    visitId, items: [{ description: 'Review', quantity: 1, rate: 250 }]
                }, 99);
                expect(() => service.voidInvoice(invoice.id, '', 99)).toThrow('reason is required');
                const payment: any = service.recordPayment({ invoiceId: invoice.id, amount: 250, method: 'cash' }, 99);
                expect(() => service.voidInvoice(invoice.id, 'Mistake', 99))
                    .toThrow('Reverse or refund');
                service.refundPayment({ paymentId: payment.id, reason: 'Visit cancelled' }, 99);
                const voided: any = service.voidInvoice(invoice.id, 'Visit cancelled', 99);
                expect(voided.status).toBe('voided');
                expect(voided.void_reason).toBe('Visit cancelled');
                expect(() => service.voidInvoice(invoice.id, 'Again', 99)).toThrow('already voided');
                expect(() => service.recordPayment({ invoiceId: invoice.id, amount: 10, method: 'cash' }, 99))
                    .toThrow('Voided invoices');
            });

            it('lists visit invoices with balances', () => {
                service.createInvoice({ visitId, items: [{ description: 'A', quantity: 1, rate: 100 }] }, 99);
                service.createInvoice({ visitId, items: [{ description: 'B', quantity: 1, rate: 200 }] }, 99);
                const list: any[] = service.getVisitInvoices(visitId);
                expect(list).toHaveLength(2);
                expect(list[0].balance.due).toBe(100);
                expect(() => service.getInvoice(424242)).toThrow('not found');
            });

            it('closes the day from the ledger with review flags', () => {
                const now = new Date();
                const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
                const invoice: any = service.createInvoice({
                    visitId, items: [{ description: 'Dressing', quantity: 1, rate: 500 }]
                }, 99);
                service.recordPayment({ invoiceId: invoice.id, amount: 200, method: 'cash' }, 99);
                service.recordPayment({ invoiceId: invoice.id, amount: 300, method: 'upi' }, 99);
                const other: any = service.createInvoice({
                    visitId, items: [{ description: 'Review', quantity: 1, rate: 250 }]
                }, 99);
                service.voidInvoice(other.id, 'Duplicate entry', 99);
                const close: any = service.getDailyClose(today);
                expect(close.collected).toBe(500);
                expect(close.nets).toMatchObject({ cash: 200, upi: 300 });
                expect(close.invoices.find((r: any) => r.status === 'voided').count).toBe(1);
                const flagged = close.review.map((r: any) => r.kind);
                expect(flagged).not.toContain('reversal');
                expect(close.review.find((r: any) => r.method === 'upi').reference).toBeNull();
                expect(() => service.getDailyClose('not-a-date')).toThrow('YYYY-MM-DD');
                expect(() => service.getDailyClose('2026-13-99')).toThrow('real calendar day');
                expect(() => service.getDailyClose('')).toThrow('YYYY-MM-DD');
            });
        });

        it('previews merge candidates with move counts and warnings', () => {
            db.prepare('DELETE FROM patients').run();
            const s: any = service.savePatient({ name: 'Survivor', mobile: '9111111111', age: 40, gender: 'Male' });
            const d: any = service.savePatient({ name: 'Duplicate', mobile: '9222222222', age: 38, gender: 'Male' });
            const sid = Number(s.lastInsertRowid);
            const did = Number(d.lastInsertRowid);
            service.saveVitals({ patient_id: did, pulse: 70, systolic_bp: 120, diastolic_bp: 80 }, 99);
            const preview: any = service.previewPatientMerge({ survivorId: sid, duplicateId: did });
            expect(preview.survivor.id).toBe(sid);
            expect(preview.warnings).toEqual([]);
            expect(preview.counts.vitals).toBe(1);
            expect(() => service.previewPatientMerge({ survivorId: sid, duplicateId: sid }))
                .toThrow('must differ');
            expect(() => service.previewPatientMerge({ survivorId: sid, duplicateId: 424242 }))
                .toThrow('not found');
            db.prepare(`INSERT INTO visits (patient_id, status) VALUES (?, 'in-progress')`).run(did);
            expect(service.previewPatientMerge({ survivorId: sid, duplicateId: did }).warnings.length)
                .toBeGreaterThan(0);
            db.prepare(`DELETE FROM visits WHERE patient_id = ?`).run(did);
        });

        it('merges charts, reassigns rows, and rolls back exactly', () => {
            db.prepare('DELETE FROM patients').run();
            const s: any = service.savePatient({ name: 'Survivor', mobile: '9111111111', age: 40, gender: 'Male' });
            const d: any = service.savePatient({
                name: 'Duplicate', mobile: '9222222222', age: 38, gender: 'Male',
                abha_address: 'dup@sbx', abha_name: 'Dup'
            });
            const sid = Number(s.lastInsertRowid);
            const did = Number(d.lastInsertRowid);
            service.saveVitals({ patient_id: did, pulse: 70, systolic_bp: 120, diastolic_bp: 80 }, 99);
            service.addToQueue(did, 2, 99);
            db.prepare(`INSERT INTO patient_allergies (patient_id, substance, severity, status)
                VALUES (?, 'Penicillin', 'high', 'active')`).run(did);

            expect(() => service.mergePatients({ survivorId: sid, duplicateId: did, reason: '' }, 99))
                .toThrow('reason is required');
            const merged: any = service.mergePatients(
                { survivorId: sid, duplicateId: did, reason: 'Same person, two spellings' }, 99);
            expect(merged.moved).toBeGreaterThan(0);
            // Rows moved, duplicate linked away, ABHA followed the survivor.
            expect(db.prepare('SELECT COUNT(*) as count FROM vitals WHERE patient_id = ?').get(did))
                .toMatchObject({ count: 0 });
            expect(db.prepare('SELECT COUNT(*) as count FROM vitals WHERE patient_id = ?').get(sid))
                .toMatchObject({ count: 1 });
            expect(service.getPatientById(did).merged_into).toBe(sid);
            expect(service.getPatientById(sid).abha_address).toBe('dup@sbx');
            // Merged charts vanish from lists and duplicate search.
            expect(service.getPatients('Duplicate')).toEqual([]);
            expect(service.findDuplicateCandidates({ name: 'Duplicate' })).toEqual([]);
            // Second merge of the same pair is refused.
            expect(() => service.mergePatients({ survivorId: sid, duplicateId: did, reason: 'x' }, 99))
                .toThrow('already merged');

            const undone: any = service.unmergePatients(did, 99);
            expect(undone.movedBack).toBeGreaterThan(0);
            expect(db.prepare('SELECT COUNT(*) as count FROM vitals WHERE patient_id = ?').get(did))
                .toMatchObject({ count: 1 });
            expect(service.getPatientById(did).merged_into).toBeNull();
            expect(service.getPatientById(did).abha_address).toBe('dup@sbx');
            expect(service.getPatientById(sid).abha_address).toBeNull();
            expect(() => service.unmergePatients(did, 99)).toThrow('No open merge');
        });

        describe('merge keeps the whole history', () => {
            const tables = ['prescriptions', 'lab_orders', 'lab_results', 'invoices', 'follow_ups',
                'abdm_hip_links', 'patient_identifiers'];
            const owned = (table: string, patientId: number) => Number((db.prepare(
                `SELECT COUNT(*) as count FROM ${table} WHERE patient_id = ?`).get(patientId) as any).count);

            function seed() {
                db.prepare('DELETE FROM patients').run();
                const s: any = service.savePatient({ name: 'Survivor', mobile: '9111111111', age: 40, gender: 'Male' });
                const d: any = service.savePatient({
                    name: 'Duplicate', mobile: '9222222222', age: 38, gender: 'Male', abha_number: '91-1111-2222-3337'
                });
                const sid = Number(s.lastInsertRowid);
                const did = Number(d.lastInsertRowid);
                db.exec('PRAGMA foreign_keys = OFF');
                db.prepare(`INSERT INTO prescriptions (visit_id, patient_id, rx_number, requester_id) VALUES (1, ?, 'RX-1', 99)`).run(did);
                db.prepare(`INSERT INTO lab_orders (visit_id, patient_id, test_code, test_name) VALUES (1, ?, 'HB', 'Hb')`).run(did);
                db.prepare(`INSERT INTO lab_results (order_id, patient_id, analyte_code, analyte_name, value_num) VALUES (1, ?, 'HB', 'Hb', 12)`).run(did);
                db.prepare(`INSERT INTO invoices (number, visit_id, patient_id, total) VALUES ('INV-1', 1, ?, 100)`).run(did);
                db.prepare(`INSERT INTO follow_ups (visit_id, patient_id, due_date) VALUES (1, ?, '2027-01-01')`).run(did);
                db.prepare(`INSERT INTO abdm_hip_links (care_context_ref, abha_address, patient_id, via) VALUES ('OP-1', 'd@sbx', ?, 'clinic')`).run(did);
                db.exec('PRAGMA foreign_keys = ON');
                service.saveIdentifier(did, { system: 'abha-number', value: '91-1111-2222-3337' });
                return { sid, did };
            }
            const numberOf = (id: number) => (service.getPatientById(id) as any).abha_number;

            function expectOwner(owner: number, other: number) {
                for (const table of tables) {
                    expect([table, owned(table, owner) > 0, owned(table, other)]).toEqual([table, true, 0]);
                }
                expect(numberOf(owner)).toBeTruthy();
                expect(numberOf(other)).toBeNull();
            }

            it('moves every patient table and the ABHA number, and undoes it', () => {
                const { sid, did } = seed();
                service.mergePatients({ survivorId: sid, duplicateId: did, reason: 'same person' }, 99);
                expectOwner(sid, did);
                service.unmergePatients(did, 99);
                expectOwner(did, sid);
            });

            it('repairs charts merged before those tables were covered', async () => {
                const { sid, did } = seed();
                const merge = db.prepare(`INSERT INTO patient_merges (survivor_id, duplicate_id, reason)
                    VALUES (?, ?, 'old merge')`).run(sid, did);
                expect(Number(merge.lastInsertRowid)).toBeGreaterThan(0);
                db.prepare('UPDATE patients SET merged_into = ? WHERE id = ?').run(sid, did);
                await service.migrate();
                await service.migrate();
                expectOwner(sid, did);
                service.unmergePatients(did, 99);
                expectOwner(did, sid);
            });

            it('refuses to merge two different ABHA numbers', () => {
                const { sid, did } = seed();
                db.prepare(`UPDATE patients SET abha_number = '91-9999-8888-7777' WHERE id = ?`).run(sid);
                expect(() => service.mergePatients({ survivorId: sid, duplicateId: did, reason: 'x' }, 99))
                    .toThrow('ABHA numbers');
            });
        });

        it('moves rows in text-PK tables and restores them on unmerge', () => {
            db.prepare('DELETE FROM patients').run();
            const s: any = service.savePatient({ name: 'Survivor', mobile: '9555555555', age: 40, gender: 'Male' });
            const d: any = service.savePatient({ name: 'Duplicate', mobile: '9666666666', age: 38, gender: 'Male' });
            const sid = Number(s.lastInsertRowid);
            const did = Number(d.lastInsertRowid);
            const queue: any = service.addToQueue(did, 1, 99);
            const qid = Number(queue.lastInsertRowid);
            const visit = db.prepare(`INSERT INTO visits (patient_id, queue_entry_id, status)
                VALUES (?, ?, 'finished')`).run(did, qid);
            db.prepare(`INSERT INTO encounter_requests
                (request_id, operation, encounter_id, patient_id, queue_entry_id, actor_id)
                VALUES ('req-merge-1', 'begin', ?, ?, ?, 99)`)
                .run(Number(visit.lastInsertRowid), did, qid);
            service.mergePatients({ survivorId: sid, duplicateId: did, reason: 'text PK move' }, 99);
            expect(db.prepare(`SELECT patient_id FROM encounter_requests WHERE request_id = 'req-merge-1'`).get())
                .toMatchObject({ patient_id: sid });
            service.unmergePatients(did, 99);
            expect(db.prepare(`SELECT patient_id FROM encounter_requests WHERE request_id = 'req-merge-1'`).get())
                .toMatchObject({ patient_id: did });
        });

        it('refuses merges that would strand active or doubly-linked charts', () => {            db.prepare('DELETE FROM patients').run();
            const s: any = service.savePatient({ name: 'S', mobile: '9333333333', age: 40, gender: 'Male' });
            const d: any = service.savePatient({
                name: 'D', mobile: '9444444444', age: 40, gender: 'Male',
                abha_address: 'd@sbx', abha_name: 'D'
            });
            const sid = Number(s.lastInsertRowid);
            const did = Number(d.lastInsertRowid);
            db.prepare(`INSERT INTO visits (patient_id, status) VALUES (?, 'in-progress')`).run(did);
            expect(() => service.mergePatients({ survivorId: sid, duplicateId: did, reason: 'x' }, 99))
                .toThrow('active encounter');
            db.prepare(`DELETE FROM visits WHERE patient_id = ?`).run(did);
            service.savePatient({ id: sid, name: 'S', abha_address: 's@sbx', abha_name: 'S' });
            expect(() => service.mergePatients({ survivorId: sid, duplicateId: did, reason: 'x' }, 99))
                .toThrow('health IDs');
        });

        it('serves sanitized settings without secrets', () => {
            db.prepare(`INSERT INTO settings (abdm_callback_secret) VALUES ('super-secret')`).run();
            service.saveSettings({ clinic_name: 'Test Clinic' });
            const settings: any = service.getSanitizedSettings();
            expect(settings?.clinic_name).toBe('Test Clinic');
            expect('abdm_callback_secret' in settings).toBe(false);
            expect('callback_secret' in settings).toBe(false);
        });

        it('audits authentication lifecycle without secrets', () => {
            service.auditLoginAttempt({ username: 'admin', ok: true, user: { id: 99, username: 'admin', role: 'admin' } });
            service.auditLoginAttempt({ username: 'nurse_nancy', ok: false });
            service.auditLogout({ user: { id: 20, username: 'nurse_nancy' } });
            service.auditLogout({});
            service.auditDenial({ user: { id: 20, role: 'nurse' }, method: 'deletePatient', channel: 'ipc' });
            service.auditDenial({ user: null, method: 'saveSettings', channel: 'lan' });
            const rows: any[] = service.getAuditLogs(10);
            const actions = rows.map((r) => r.action);
            for (const expected of ['AUTH_LOGIN', 'AUTH_LOGIN_FAIL', 'AUTH_LOGOUT', 'AUTH_DENIED']) {
                expect(actions).toContain(expected);
            }
            const blob = JSON.stringify(rows);
            expect(blob).not.toMatch(/Password1!|s3cret|argon2|\$2[aby]\$/);
            const login = rows.find((r) => r.action === 'AUTH_LOGIN');
            expect(login.user_id).toBe(99);
            const denied = rows.filter((r) => r.action === 'AUTH_DENIED');
            expect(denied).toHaveLength(2);
            expect(denied[0].details).toContain('deletePatient');
        });

        it('keeps the audit trail append-only', () => {
            // Static backstop (also asserted in code review): no statement
            // outside specs mutates audit_logs after insert.
            const fs = require('node:fs');
            const path = require('node:path');
            const roots = ['src/main', 'src/server'];
            const offenders: string[] = [];
            const walk = (dir: string) => {
                for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                    const full = path.join(dir, entry.name);
                    if (entry.isDirectory()) { walk(full); continue; }
                    if (!full.endsWith('.ts') || full.endsWith('.spec.ts')) continue;
                    const text = fs.readFileSync(full, 'utf8');
                    if (/UPDATE\s+audit_logs|DELETE\s+FROM\s+audit_logs/i.test(text)) {
                        offenders.push(full);
                    }
                }
            };
            walk('src/main');
            walk('src/server');
            expect(offenders).toEqual([]);
        });
        });

        it('keeps consent transitions monotonic', () => {
            const row: any = service.createConsentRequest({
                abhaAddress: 'mono@sbx', hiTypes: ['Prescription'], gatewayRequestId: 'mono-1'
            }, 10);
            service.updateConsentStatus(row.id, 'denied', null, 10);
            expect(() => service.updateConsentStatus(row.id, 'granted', null, 10))
                .toThrow('a new request is required');
            // Same-state re-application (gateway retries) stays idempotent.
            expect(service.updateConsentStatus(row.id, 'denied', null, 10).status).toBe('denied');

            const row2: any = service.createConsentRequest({
                abhaAddress: 'mono2@sbx', hiTypes: ['Prescription'], gatewayRequestId: 'mono-2'
            }, 10);
            service.updateConsentStatus(row2.id, 'granted', null, 10);
            service.updateConsentStatus(row2.id, 'expired', null, 10);
            expect(() => service.updateConsentStatus(row2.id, 'granted', null, 10))
                .toThrow('a new request is required');
        });

        it('rejects consent requests mismatched to the patient link', () => {
            db.prepare("UPDATE patients SET abha_address = 'linked@sbx' WHERE id = 1").run();
            expect(() => service.createConsentRequest({
                patientId: 1, abhaAddress: 'other@sbx', hiTypes: ['Prescription']
            }, 10)).toThrow('does not belong to this patient');
            expect(() => service.createConsentRequest({
                patientId: 999, abhaAddress: 'other@sbx', hiTypes: ['Prescription']
            }, 10)).toThrow('Patient not found');
            const ok: any = service.createConsentRequest({
                patientId: 1, abhaAddress: 'linked@sbx', hiTypes: ['Prescription']
            }, 10);
            expect(ok.patient_id).toBe(1);
            const unlinked: any = service.createConsentRequest({
                patientId: 2, abhaAddress: 'fresh@sbx', hiTypes: ['Prescription']
            }, 10);
            expect(unlinked.patient_id).toBe(2);
        });

        it('stores push batches atomically and idempotently', () => {
            const consent: any = service.createConsentRequest({
                patientId: 1, abhaAddress: 'batch@sbx', hiTypes: ['Prescription']
            }, 10);
            const batch = [
                { consentId: consent.id, patientId: 1, bundleJson: JSON.stringify({ n: 1 }), expiresAt: null },
                { consentId: consent.id, patientId: 1, bundleJson: JSON.stringify({ n: 2 }), expiresAt: null }
            ];
            const first = service.storeFetchedRecordBatch(batch, 10);
            expect(first).toHaveLength(2);
            // Retry lands idempotently: same rows, no duplicates.
            const retry = service.storeFetchedRecordBatch(batch, 10);
            expect(retry.map((r: any) => r.id).sort()).toEqual(first.map((r: any) => r.id).sort());
            expect(service.getFetchedRecords(1, true)).toHaveLength(2);
            // A bad bundle aborts the whole batch: nothing is stored.
            expect(() => service.storeFetchedRecordBatch([
                { consentId: consent.id, patientId: 1, bundleJson: JSON.stringify({ n: 3 }), expiresAt: null },
                { consentId: consent.id, patientId: 1, bundleJson: 'not-json', expiresAt: null }
            ], 10)).toThrow();
            expect(service.getFetchedRecords(1, true)).toHaveLength(2);
        });
    });
