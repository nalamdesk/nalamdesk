import { findLabTest, flagResult } from '../../shared/lab-catalog';
import { localDateISO } from '../../shared/local-date';
import {
    DEMO_ALLERGIES, DEMO_AREAS, DEMO_BLOOD_GROUPS, DEMO_CASES, DEMO_FEMALE_NAMES, DEMO_FEMALE_SURNAMES, DEMO_MALE_NAMES,
    DEMO_MEDICINES, DEMO_SURNAMES, DemoCase, demoRandom
} from './demoClinicData';

export const DEMO_PATIENT_COUNT = 160;
const HISTORY_DAYS = 180;
const FEE = 300;

export interface DemoClinicContext {
    db: any;
    facilityId: number;
    /** Who is loading it: recorded as the author of what has no doctor of its own. */
    actorId: number;
    savePatient(patient: any): any;
    addToQueue(patientId: number, options: any, actorId: number): any;
}

export interface DemoClinicSnapshot {
    patientIds: number[];
    stockBatchIds: number[];
    reorderKeys: string[];
}

/** SQLite's CURRENT_TIMESTAMP form (UTC). */
const stamp = (at: Date) => at.toISOString().slice(0, 19).replace('T', ' ');

/**
 * Fills an empty clinic with six months of made-up practice. Past records are
 * written straight to their tables because they carry past times, which the
 * desk's own commands (rightly) never accept. Runs inside the caller's
 * transaction.
 */
export function seedDemoClinic(ctx: DemoClinicContext, now: Date = new Date()): DemoClinicSnapshot {
    const { db, facilityId, actorId } = ctx;
    const rng = demoRandom(20260401);
    const snapshot: DemoClinicSnapshot = { patientIds: [], stockBatchIds: [], reorderKeys: [] };

    /** A clinic-hours time `days` from today, never on a past Sunday. */
    const day = (days: number, minutes = rng.int(9 * 60, 18 * 60)) => {
        const at = new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, 0, minutes);
        if (days < 0 && at.getDay() === 0) at.setDate(at.getDate() - 1);
        return at;
    };
    /** Earlier today, however soon after midnight the clinic is loaded. */
    const earlierToday = (minutesAgo: number) => {
        const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
        return new Date(Math.max(midnight + 1000, now.getTime() - minutesAgo * 60_000));
    };
    const insert = (table: string, row: Record<string, unknown>): number => {
        const columns = Object.keys(row);
        const result = db.prepare(`INSERT INTO ${table} (${columns.join(', ')})
            VALUES (${columns.map(() => '?').join(', ')})`).run(...columns.map((c) => row[c] ?? null));
        return Number(result.lastInsertRowid);
    };

    let invoiceNo = 0;
    let receiptNo = 0;
    const bill = (visitId: number, patientId: number, at: Date, extra: number) => {
        const total = FEE + extra;
        const roll = rng.int(1, 100);
        const status = roll <= 90 ? 'paid' : roll <= 95 ? 'partial' : 'unpaid';
        // Their own series, so a real clinic's invoice numbers are never used up.
        const invoiceId = insert('invoices', {
            number: `DEMO-INV-${String(++invoiceNo).padStart(6, '0')}`, visit_id: visitId, patient_id: patientId,
            status, subtotal: total, total, created_by: actorId, created_at: stamp(at), facility_id: facilityId
        });
        insert('invoice_items', { invoice_id: invoiceId, description: 'Consultation fee', quantity: 1, rate: FEE, amount: FEE });
        if (extra) insert('invoice_items', { invoice_id: invoiceId, description: 'Lab tests', quantity: 1, rate: extra, amount: extra });
        if (status === 'unpaid') return;
        const method = rng.pick(['cash', 'cash', 'upi', 'upi', 'upi', 'card']);
        insert('payments', {
            receipt_no: `DEMO-RCP-${String(++receiptNo).padStart(6, '0')}`, invoice_id: invoiceId, kind: 'payment',
            amount: status === 'paid' ? total : FEE / 2, method,
            reference: method === 'cash' ? null : `DEMO${rng.int(100000, 999999)}`,
            received_by: actorId, created_at: stamp(at), facility_id: facilityId
        });
    };

    const vitals = (patientId: number, age: number, demoCase: DemoCase, at: Date,
        link: { visit_id?: number; queue_entry_id?: number }) => {
        const high = demoCase.diagnosis === 'Hypertension';
        const fever = /fever|pharyngitis|infection/i.test(demoCase.diagnosis) && rng.chance(0.5);
        const height = age < 12 ? 100 + age * 4 : rng.int(150, 178);
        const weight = age < 12 ? 10 + age * 3 : rng.int(48, 88);
        insert('vitals', {
            patient_id: patientId, ...link, height, weight, bmi: Math.round((weight / (height / 100) ** 2) * 10) / 10,
            temperature: fever ? rng.int(1002, 1028) / 10 : rng.int(976, 989) / 10,
            systolic_bp: high ? rng.int(132, 162) : rng.int(108, 128),
            diastolic_bp: high ? rng.int(84, 98) : rng.int(68, 82),
            pulse: rng.int(68, 96), respiratory_rate: rng.int(14, 20), spo2: rng.int(96, 99),
            effective_time: at.toISOString(), recorded_at: stamp(at), performer_id: actorId, status: 'final'
        });
    };

    const labs = (visitId: number, patientId: number, codes: string[], at: Date, pending: boolean) => {
        for (const code of codes) {
            const test = findLabTest(code);
            if (!test) continue;
            const orderId = insert('lab_orders', {
                visit_id: visitId, patient_id: patientId, facility_id: facilityId, test_code: test.code,
                test_name: test.name, status: pending ? 'ordered' : 'resulted', ordered_by: actorId, ordered_at: stamp(at),
                resulted_by: pending ? null : actorId, resulted_at: pending ? null : stamp(at)
            });
            if (pending) continue;
            for (const analyte of test.analytes as any[]) {
                let value: number | null = null;
                if (!analyte.text && analyte.low != null && analyte.high != null) {
                    const span = analyte.high - analyte.low;
                    const raw = analyte.low + span * (rng.int(rng.chance(0.25) ? 100 : 15, rng.chance(0.25) ? 140 : 90) / 100);
                    value = Math.round(raw * 10) / 10;
                }
                insert('lab_results', {
                    order_id: orderId, patient_id: patientId, analyte_code: analyte.code, analyte_name: analyte.name,
                    value_num: value, value_text: value == null ? 'Negative' : null, unit: analyte.unit ?? null,
                    ref_low: analyte.low ?? null, ref_high: analyte.high ?? null,
                    flag: value == null ? null : flagResult(value, analyte.low, analyte.high),
                    recorded_by: actorId, recorded_at: stamp(at)
                });
            }
        }
    };

    const visit = (patient: { id: number; age: number }, demoCase: DemoCase, at: Date,
        options: { queueEntryId?: number; followUpDays?: number; latest?: boolean } = {}) => {
        const medicines = demoCase.medicines.map((key) => DEMO_MEDICINES[key]);
        const lines = medicines.map((m) => ({
            medicine: m.medicine, form: m.form, dosage: m.dosage, route: m.route, frequency: m.frequency,
            duration: m.duration, instruction: m.instruction, quantity: m.quantity, quantity_unit: m.unit
        }));
        const visitId = insert('visits', {
            patient_id: patient.id, doctor_id: actorId, author_id: actorId, date: stamp(at),
            diagnosis: demoCase.diagnosis, diagnosis_type: demoCase.chronic ? 'Chronic' : 'Acute',
            symptoms: demoCase.symptoms, examination_notes: demoCase.notes, prescription_json: JSON.stringify(lines),
            amount_paid: FEE, status: 'finished', started_at: stamp(at), completed_at: stamp(at), updated_at: stamp(at),
            queue_entry_id: options.queueEntryId ?? null, facility_id: facilityId
        });
        vitals(patient.id, patient.age, demoCase, at, { visit_id: visitId, queue_entry_id: options.queueEntryId });

        const prescriptionId = insert('prescriptions', {
            visit_id: visitId, patient_id: patient.id, requester_id: actorId, authored_at: stamp(at)
        });
        db.prepare('UPDATE prescriptions SET rx_number = ? WHERE id = ?')
            .run(`RX-${String(100000 + prescriptionId).padStart(6, '0')}`, prescriptionId);
        lines.forEach((line, index) => insert('prescription_items', {
            prescription_id: prescriptionId, line_no: index + 1, ...line
        }));

        const ordered = !!demoCase.labs && rng.chance(0.55);
        if (ordered) labs(visitId, patient.id, demoCase.labs!, at, !!options.latest && rng.chance(0.3));
        bill(visitId, patient.id, at, ordered ? demoCase.labs!.length * 250 : 0);

        if (options.followUpDays != null) {
            const due = new Date(at);
            due.setDate(due.getDate() + options.followUpDays);
            const open = !!options.latest;
            insert('follow_ups', {
                visit_id: visitId, patient_id: patient.id, facility_id: facilityId, due_date: localDateISO(due),
                status: open ? 'open' : 'done', closed_by: open ? null : actorId,
                closed_at: open ? null : stamp(due < now ? due : now), created_at: stamp(at)
            });
        }
    };

    const appointment = (patientId: number, at: Date, reason: string, status: string) => {
        const id = insert('appointments', {
            patient_id: patientId, date: localDateISO(at),
            time: `${String(at.getHours()).padStart(2, '0')}:${at.getMinutes() < 30 ? '00' : '30'}`,
            reason, status, doctor_id: actorId, facility_id: facilityId, created_at: stamp(day(-20))
        });
        insert('appointment_history', { appointment_id: id, to_status: status, actor_id: actorId });
    };

    // Patients and their history.
    const patients: { id: number; age: number; demoCase: DemoCase }[] = [];
    const names = new Set<string>();
    for (let index = 0; index < DEMO_PATIENT_COUNT; index++) {
        const female = rng.chance(0.55);
        let name = '';
        while (!name || names.has(name)) {
            const first = rng.pick(female ? DEMO_FEMALE_NAMES : DEMO_MALE_NAMES);
            const surname = rng.pick(female ? DEMO_SURNAMES.concat(DEMO_FEMALE_SURNAMES) : DEMO_SURNAMES);
            if (first !== surname) name = `${first} ${surname}`;
        }
        names.add(name);
        const demoCase = rng.pick(DEMO_CASES);
        const age = rng.int(...demoCase.ages);
        const saved: any = ctx.savePatient({
            name, age, gender: female ? 'Female' : 'Male',
            // Indian mobiles start 6 to 9, so these can never ring anyone.
            mobile: `50000${String(index + 1).padStart(5, '0')}`,
            address: `${rng.int(1, 120)} ${rng.pick(DEMO_AREAS)}`, blood_group: rng.pick(DEMO_BLOOD_GROUPS)
        });
        const id = Number(saved?.lastInsertRowid ?? saved?.id);
        if (!Number.isInteger(id) || id <= 0) throw new Error('Demo data could not create the patient record.');
        snapshot.patientIds.push(id);
        patients.push({ id, age, demoCase });

        const visits = demoCase.chronic ? rng.int(3, 5) : rng.int(1, 2);
        const last = -rng.int(1, demoCase.chronic ? 40 : HISTORY_DAYS - 30);
        const first = day(last - (visits - 1) * 30);
        db.prepare('UPDATE patients SET created_at = ? WHERE id = ?').run(stamp(first), id);
        for (let n = 0; n < visits; n++) {
            const chosen = demoCase.chronic ? demoCase : n === visits - 1 ? demoCase : rng.pick(DEMO_CASES.filter(
                (c) => !c.chronic && age >= c.ages[0] && age <= c.ages[1]).concat(demoCase));
            const latest = n === visits - 1;
            visit({ id, age }, chosen, day(last - (visits - 1 - n) * 30),
                { latest, followUpDays: chosen.chronic ? 30 : undefined });
        }

        if (demoCase.chronic) {
            insert('patient_conditions', {
                patient_id: id, condition_name: demoCase.diagnosis, recorder_id: actorId,
                onset_date: localDateISO(day(-rng.int(400, 2500)))
            });
            for (const key of demoCase.medicines) {
                const m = DEMO_MEDICINES[key];
                insert('patient_medications', {
                    patient_id: id, medicine_name: m.medicine, dosage: m.dosage, frequency: m.frequency,
                    start_date: localDateISO(first), recorder_id: actorId
                });
            }
        }
        if (rng.chance(0.12)) {
            // Never an allergy to something this patient is prescribed.
            const [substance, reaction] = rng.pick(DEMO_ALLERGIES);
            if (!(substance === 'Penicillin' && demoCase.medicines.includes('amoxicillin'))
                && !(substance === 'Aspirin' && demoCase.medicines.includes('ibuprofen'))) {
                insert('patient_allergies', { patient_id: id, substance, reaction, recorder_id: actorId });
            }
        }
    }

    // Today: some seen, some waiting, some booked for later.
    const order = patients.slice();
    for (let i = order.length - 1; i > 0; i--) {
        const j = rng.int(0, i);
        [order[i], order[j]] = [order[j], order[i]];
    }
    const [seen, waiting, booked] = [order.slice(0, 8), order.slice(8, 15), order.slice(15, 75)];
    const arrive = (patientId: number, options: any, minutesAgo: number) => {
        const queued: any = ctx.addToQueue(patientId, options, actorId);
        const queueId = Number(queued.lastInsertRowid ?? queued.id);
        db.prepare('UPDATE patient_queue SET check_in_time = ? WHERE id = ?').run(stamp(earlierToday(minutesAgo)), queueId);
        return queueId;
    };
    seen.forEach((patient, i) => {
        const minutesAgo = (seen.length - i) * 18 + 40;
        const queueEntryId = arrive(patient.id, { priority: 1, triage_notes: 'Walk-in' }, minutesAgo);
        visit(patient, patient.demoCase, earlierToday(minutesAgo - 12),
            { queueEntryId, latest: true, followUpDays: patient.demoCase.chronic ? 30 : 5 });
        db.prepare("UPDATE patient_queue SET status = 'completed' WHERE id = ?").run(queueEntryId);
    });
    waiting.forEach((patient, i) => {
        const id = arrive(patient.id, {
            priority: i === 2 ? 3 : 1, triage_notes: patient.demoCase.symptoms
        }, (waiting.length - i) * 6);
        if (i < 4) vitals(patient.id, patient.age, patient.demoCase, earlierToday((waiting.length - i) * 6 - 2), { queue_entry_id: id });
    });

    booked.forEach((patient, i) => {
        const reason = patient.demoCase.chronic ? `${patient.demoCase.diagnosis} review` : 'Consultation';
        if (i < 5) appointment(patient.id, day(0, 16 * 60 + i * 30), reason, i % 2 ? 'booked' : 'confirmed');
        else if (i < 35) appointment(patient.id, day(rng.int(1, 14)), reason, rng.chance(0.6) ? 'confirmed' : 'booked');
        else appointment(patient.id, day(-rng.int(1, 28)), reason, rng.chance(0.6) ? 'cancelled' : 'no-show');
    });

    // Pharmacy shelf, only if the clinic has none of its own to mix it with.
    const shelf = db.prepare('SELECT COUNT(*) AS n FROM stock_batches WHERE facility_id = ?').get(facilityId) as any;
    if (!Number(shelf?.n)) {
        const stocked = Object.values(DEMO_MEDICINES).filter((m) => m.medicine !== 'Clotrimazole 1% cream');
        stocked.forEach((m, index) => {
            // A few run low or expire soon, so the warnings have something to show.
            const qty = index % 6 === 1 ? rng.int(4, 18) : rng.int(80, 600);
            const expires = index % 7 === 3 ? rng.int(15, 50) : rng.int(180, 720);
            const batchId = insert('stock_batches', {
                facility_id: facilityId, medicine_name: m.medicine, batch_no: `DEMO-${100 + index}`,
                expiry_date: localDateISO(day(expires)), unit: m.unit, qty_on_hand: qty,
                mrp: rng.int(2, 40), cost: rng.int(1, 2), supplier: 'Demo Pharma Distributors', received_by: actorId
            });
            insert('stock_moves', { batch_id: batchId, facility_id: facilityId, kind: 'receive', qty, created_by: actorId });
            snapshot.stockBatchIds.push(batchId);
            const key = `name:${m.medicine.trim().toLowerCase()}`;
            const added = db.prepare(`INSERT OR IGNORE INTO stock_reorder_levels
                (facility_id, medicine_key, reorder_level) VALUES (?, ?, 30)`).run(facilityId, key);
            if (added.changes) snapshot.reorderKeys.push(key);
        });
    }
    return snapshot;
}

/**
 * Removes the made-up patients with everything recorded for them, and the
 * made-up stock. Runs inside the caller's transaction.
 */
export function clearDemoClinic(db: any, facilityId: number, snapshot: Partial<DemoClinicSnapshot>): void {
    const ids = (snapshot.patientIds || []).map(Number);
    const run = (sql: string, ...params: unknown[]) => db.prepare(sql).run(...params);
    for (const id of ids) {
        const merged = db.prepare('SELECT id FROM patients WHERE merged_into = ?').all(id) as any[];
        if (merged.some((row) => !ids.includes(Number(row.id)))) {
            throw new Error('A patient you added was merged into a demo patient. Undo that merge first.');
        }
    }
    for (const id of ids) {
        const visits = 'SELECT id FROM visits WHERE patient_id = ?';
        const orders = 'SELECT id FROM prescriptions WHERE patient_id = ?';
        const queue = 'SELECT id FROM patient_queue WHERE patient_id = ?';
        run(`DELETE FROM payments WHERE invoice_id IN (SELECT id FROM invoices WHERE patient_id = ?)`, id);
        run(`DELETE FROM invoice_items WHERE invoice_id IN (SELECT id FROM invoices WHERE patient_id = ?)`, id);
        run('DELETE FROM invoices WHERE patient_id = ?', id);
        run('DELETE FROM lab_results WHERE patient_id = ?', id);
        run('DELETE FROM lab_orders WHERE patient_id = ?', id);
        run('DELETE FROM follow_ups WHERE patient_id = ?', id);
        run(`DELETE FROM prescription_prints WHERE prescription_id IN (${orders})`, id);
        run(`DELETE FROM prescription_items WHERE prescription_id IN (${orders})`, id);
        run('UPDATE prescriptions SET replaces_id = NULL WHERE patient_id = ?', id);
        run('DELETE FROM prescriptions WHERE patient_id = ?', id);
        run('DELETE FROM encounter_requests WHERE patient_id = ?', id);
        run(`DELETE FROM vitals WHERE patient_id = ? OR visit_id IN (${visits})`, id, id);
        run(`DELETE FROM appointment_history WHERE appointment_id IN (SELECT id FROM appointments WHERE patient_id = ?)`, id);
        run('DELETE FROM appointments WHERE patient_id = ?', id);
        run('DELETE FROM visits WHERE patient_id = ?', id);
        run(`DELETE FROM queue_triage_history WHERE queue_id IN (${queue})`, id);
        run('DELETE FROM patient_queue WHERE patient_id = ?', id);
        run('DELETE FROM patient_allergies WHERE patient_id = ?', id);
        run('DELETE FROM patient_conditions WHERE patient_id = ?', id);
        run('DELETE FROM patient_medications WHERE patient_id = ?', id);
        run('DELETE FROM patient_identifiers WHERE patient_id = ?', id);
        run('DELETE FROM patients WHERE id = ?', id);
    }
    for (const batchId of snapshot.stockBatchIds || []) {
        // A batch a real patient was dispensed from stays, with its record.
        const real = db.prepare('SELECT 1 FROM stock_moves WHERE batch_id = ? AND patient_id IS NOT NULL').get(Number(batchId));
        if (real) continue;
        run('DELETE FROM stock_moves WHERE batch_id = ?', Number(batchId));
        run('DELETE FROM stock_batches WHERE id = ?', Number(batchId));
    }
    for (const key of snapshot.reorderKeys || []) {
        run('DELETE FROM stock_reorder_levels WHERE facility_id = ? AND medicine_key = ?', facilityId, key);
    }
}
