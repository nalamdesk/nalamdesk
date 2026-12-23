// Fills a clinic's vault with made-up records, through the app's own database
// methods, so the data has the same shape as a clinic's. Runs inside the
// server image, with the clinic's server stopped or not yet started:
//   node seed.js seed    needs SCALE_PASSWORD (for the three made-up staff accounts)
//   node seed.js count   prints what the vault holds, as JSON
// Sizes: SCALE_PATIENTS, SCALE_VISITS. Refuses a clinic that has other patients.
'use strict';

const path = require('node:path');

const SERVER = process.env.NALAMDESK_SERVER_DIST || '/opt/nalamdesk-server/app/dist/server/server';
const { unlock } = require(path.join(SERVER, 'headless/cli.js'));
const { deps } = require(path.join(SERVER, 'headless/server-deps.js'));
const { loadServerConfig } = require(path.join(SERVER, 'headless/config.js'));

const PATIENTS = Number(process.env.SCALE_PATIENTS || 5000);
const VISITS = Number(process.env.SCALE_VISITS || 20000);
const MARKER = 'scale_test_seed';
const COUNTED = ['patients', 'visits', 'vitals', 'prescriptions', 'prescription_items', 'invoices', 'appointments', 'audit_logs'];

// The same records on every run.
let state = 42;
const random = () => ((state = (state * 48271) % 2147483647) / 2147483647);
const pick = (list) => list[Math.floor(random() * list.length)];
const between = (low, high) => Math.floor(low + random() * (high - low + 1));

const FIRST = ['Anitha', 'Arun', 'Bhavani', 'Dinesh', 'Farida', 'Ganesh', 'Hari', 'Indira', 'Joseph', 'Kavitha', 'Karthik', 'Lakshmi',
    'Mohamed', 'Meena', 'Nisha', 'Prakash', 'Priya', 'Rajesh', 'Revathi', 'Selvam', 'Suresh', 'Vani', 'Vijay', 'Yasmin'];
const LAST = ['Kumar', 'Raman', 'Devi', 'Murugan', 'Begum', 'Raja', 'Sundaram', 'Krishnan', 'Pillai', 'Nathan', 'Babu', 'Selvi'];
const TOWNS = ['Madurai', 'Trichy', 'Salem', 'Erode', 'Vellore', 'Tanjore', 'Karur', 'Dindigul'];
const CASES = [
    ['Fever and body ache for 2 days', 'Viral fever', 'Paracetamol 500 mg'],
    ['Cough and cold', 'Upper respiratory infection', 'Cetirizine 10 mg'],
    ['Burning micturition', 'Urinary tract infection', 'Nitrofurantoin 100 mg'],
    ['Follow-up, sugar review', 'Type 2 diabetes mellitus', 'Metformin 500 mg'],
    ['Headache, BP check', 'Hypertension', 'Amlodipine 5 mg'],
    ['Stomach pain after food', 'Gastritis', 'Pantoprazole 40 mg'],
    ['Knee pain on walking', 'Osteoarthritis', 'Aceclofenac 100 mg'],
    ['Loose stools since yesterday', 'Acute gastroenteritis', 'ORS sachet']
];

const line = (medicine) => ({
    medicine, form: 'Tab', route: 'Oral', dosage: '1 tablet', frequency: pick(['1-0-1', '1-1-1', '0-0-1', '1-0-0']),
    duration: pick(['3 days', '5 days', '7 days', '30 days']), instruction: 'After food'
});

function count(db) {
    return Object.fromEntries(COUNTED.map((table) => [table, db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n]));
}

async function seed(database, db) {
    const password = process.env.SCALE_PASSWORD;
    if (!password || password.length < 12) throw new Error('SCALE_PASSWORD (12 characters or more) is needed.');
    const done = db.prepare('SELECT value FROM app_meta WHERE key = ?').get(MARKER);
    if (!done && db.prepare('SELECT COUNT(*) AS n FROM patients').get().n > 0) {
        throw new Error('This clinic has patients that this test did not make, so nothing is added.');
    }
    const staff = {};
    for (const [username, role, name] of [['scale-doctor', 'doctor', 'Dr. Test Doctor'], ['scale-nurse', 'nurse', 'Test Nurse'], ['scale-desk', 'receptionist', 'Test Reception']]) {
        let user = database.getUserByUsername(username);
        if (!user) {
            await database.saveUser({ username, password, role, name, ...(role === 'doctor' ? { specialty: 'General Medicine', license_number: 'TEST-0001' } : {}) });
            user = database.getUserByUsername(username);
        }
        // A later run signs in with its own password.
        const argon2 = require(require.resolve('argon2', { paths: [SERVER] }));
        db.prepare('UPDATE users SET password = ?, password_reset_required = 0 WHERE id = ?').run(await argon2.hash(password), user.id);
        staff[role] = Number(user.id);
    }
    if (done) return;
    database.saveSettings({ doctor_name: 'Dr. Test Doctor', consultation_fee: 300 });

    // Two years of visits, spread evenly, newest last.
    const perDay = Math.max(1, Math.ceil(VISITS / 600));
    const columns = (table) => new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
    const dated = ['invoices', 'prescriptions'].filter((t) => columns(t).has('created_at') && columns(t).has('visit_id'));

    db.transaction(() => {
        const patients = [];
        for (let i = 0; i < PATIENTS; i++) {
            const saved = database.savePatient({
                name: `${pick(FIRST)} ${pick(LAST)}`, age: between(1, 85), gender: pick(['Male', 'Female']),
                mobile: `90000${String(i).padStart(5, '0')}`, address: `${between(1, 90)} Test Street, ${pick(TOWNS)}`,
                blood_group: pick(['A+', 'B+', 'O+', 'AB+', 'O-'])
            });
            const id = Number(saved.lastInsertRowid ?? saved.id);
            patients.push(id);
            if (i % 10 === 0) database.saveCondition({ patient_id: id, condition_name: 'Hypertension', onset_date: '2022-01-10' }, staff.doctor);
            if (i % 15 === 0) database.saveAllergy({ patient_id: id, substance: 'Penicillin', reaction: 'Rash' }, staff.doctor);
        }
        for (let i = 0; i < VISITS; i++) {
            // Every patient once, then repeat visits.
            const patientId = i < patients.length ? patients[i] : pick(patients);
            const [symptoms, diagnosis, medicine] = pick(CASES);
            const queued = database.addToQueue(patientId, { priority: 1, triage_notes: 'Walk-in' }, staff.receptionist);
            const queueEntryId = Number(queued.lastInsertRowid ?? queued.id);
            database.saveVitals({
                patient_id: patientId, systolic_bp: between(105, 150), diastolic_bp: between(65, 95), pulse: between(64, 100),
                spo2: between(95, 99), temperature: 97 + between(0, 30) / 10, weight: between(40, 90), height: between(145, 180)
            }, staff.nurse);
            const visit = database.beginConsultation({ patientId, queueEntryId, startRequestId: `seed-${i}` }, staff.doctor);
            database.completeConsultation({
                encounterId: visit.id,
                visit: {
                    symptoms, diagnosis, examination_notes: 'Alert. Chest clear. Abdomen soft, not tender. Advised rest and fluids.',
                    prescription: [line(medicine), line('Vitamin B complex')]
                }
            }, staff.doctor);
            database.createInvoice({ visitId: visit.id }, staff.receptionist);

            const age = Math.floor((VISITS - 1 - i) / perDay) + 1;
            const at = `datetime('now', '-${age} days')`;
            db.prepare(`UPDATE visits SET date = ${at}, started_at = ${at}, completed_at = ${at}, updated_at = ${at} WHERE id = ?`).run(visit.id);
            db.prepare(`UPDATE patient_queue SET check_in_time = ${at}, token_date = date(${at}), token_no = ? WHERE id = ?`).run((i % perDay) + 1, queueEntryId);
            db.prepare(`UPDATE vitals SET timestamp = ${at} WHERE visit_id = ?`).run(visit.id);
            for (const table of dated) db.prepare(`UPDATE ${table} SET created_at = ${at} WHERE visit_id = ?`).run(visit.id);
        }
        for (let i = 0; i < 200; i++) {
            const day = new Date(Date.now() + between(1, 14) * 86400000).toISOString().slice(0, 10);
            database.saveAppointment({ patient_id: pick(patients), date: day, time: `${between(9, 17)}:${pick(['00', '15', '30', '45'])}`.padStart(5, '0'), reason: 'Review' });
        }
        db.prepare('INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)').run(MARKER, `${PATIENTS}/${VISITS}`);
    })();
    db.pragma('wal_checkpoint(TRUNCATE)');
}

async function main() {
    const command = process.argv[2];
    if (command !== 'seed' && command !== 'count') throw new Error('Usage: node seed.js seed|count');
    const io = { out: () => {}, err: (text) => console.error(text), interactive: false, prompt: async () => '', env: process.env };
    // The app's own log lines would bury the result.
    const print = console.log;
    console.log = console.info = () => {};
    const config = loadServerConfig({ env: process.env });
    const { vault, database } = await unlock(config, io, deps);
    try {
        const db = vault.getDb();
        const started = Date.now();
        if (command === 'seed') await seed(database, db);
        print(JSON.stringify({ ...count(db), seconds: Math.round((Date.now() - started) / 1000) }));
    } finally {
        vault.closeDb();
    }
}

main().catch((error) => { console.error(`seed: ${error.message || error}`); process.exit(1); });
