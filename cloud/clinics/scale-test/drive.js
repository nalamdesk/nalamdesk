// Plays a morning at several clinics at once, against their own servers on the
// host's Docker network, and measures what the staff would feel. Made-up data
// only. Reads its plan as JSON on stdin and prints one JSON line of results;
// its output goes to a public log, so it prints numbers and method names only.
//
// plan: { seconds, patientSeconds, patients, password,
//         clinics: [{ url, codes: [doctor, nurse, desk] }],
//         demoUrl, demoLimitMs, minFreeMb }
// Exit code 3: stopped early to protect the public demo or the server.
'use strict';

const fs = require('node:fs');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const HEADERS = { 'content-type': 'application/json', 'x-nalamdesk-protocol': '1' };

const times = new Map();
const errors = new Map();
const samples = [];
let stopped = '';
let finished = false;

const record = (name, ms) => (times.get(name) ?? times.set(name, []).get(name)).push(ms);
const failed = (name, why) => errors.set(`${name}: ${why}`, (errors.get(`${name}: ${why}`) ?? 0) + 1);
const percentile = (list, p) => {
    const sorted = [...list].sort((a, b) => a - b);
    return sorted.length ? Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]) : null;
};
const summary = (list) => ({ n: list.length, p50: percentile(list, 0.5), p95: percentile(list, 0.95), max: percentile(list, 1) });

async function call(name, url, body, headers = {}) {
    const started = performance.now();
    try {
        const response = await fetch(url, {
            method: 'POST', headers: { ...HEADERS, ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000)
        });
        const json = await response.json().catch(() => null);
        record(name, performance.now() - started);
        if (!response.ok) { failed(name, response.status); return null; }
        return json ?? {};
    } catch (error) {
        failed(name, error.name);
        return null;
    }
}

async function signIn(clinic, password) {
    const staff = {};
    await Promise.all([['doctor', 'scale-doctor'], ['nurse', 'scale-nurse'], ['desk', 'scale-desk']].map(async ([role, username], index) => {
        const joined = await call('join a computer', `${clinic.url}/api/devices/join`, { code: clinic.codes[index], name: `Scale ${role}` });
        if (!joined?.deviceToken) return;
        const device = { 'x-nalamdesk-device': joined.deviceToken };
        const login = await call('sign in', `${clinic.url}/api/auth/login`, { username, password }, device);
        if (!login?.token) return;
        const headers = { ...device, authorization: `Bearer ${login.token}` };
        staff[role] = {
            headers,
            ipc: (method, ...args) => call(method, `${clinic.url}/api/ipc/${method}`, args, headers)
        };
    }));
    return staff.doctor && staff.nurse && staff.desk ? staff : null;
}

// The live-update stream every open computer holds.
async function listen(clinic, person, until) {
    try {
        const response = await fetch(`${clinic.url}/api/events`, { headers: { ...HEADERS, ...person.headers }, signal: AbortSignal.timeout(until - Date.now()) });
        for await (const _ of response.body) { /* discarded */ }
    } catch { /* ends with the phase */ }
}

async function screen(person, until) {
    await sleep(Math.random() * 10_000);
    while (Date.now() < until && !stopped) {
        await person.ipc('getQueueBoard');
        await sleep(10_000);
    }
}

// One patient from the front desk to the bill, over and over.
async function patients(staff, index, plan, until) {
    await sleep(Math.random() * plan.patientSeconds * 1000);
    for (let n = 0; Date.now() < until && !stopped; n++) {
        const started = Date.now();
        // A patient nobody else in this run has queued.
        const patientId = 1 + ((plan.offset + index * 97 + n) % plan.patients);
        const desk = staff.desk.ipc;
        const doctor = staff.doctor.ipc;
        await desk('getPatients', `90000${String(patientId - 1).padStart(5, '0')}`);
        const queued = await desk('addToQueue', { patientId, priority: 1, triage_notes: 'Walk-in' });
        const queueEntryId = Number(queued?.lastInsertRowid ?? queued?.id);
        if (queueEntryId) {
            await staff.nurse.ipc('saveVitals', { patient_id: patientId, systolic_bp: 120, diastolic_bp: 80, pulse: 76, spo2: 98, temperature: 98.6 });
            const visit = await doctor('beginConsultation', { patientId, queueEntryId, startRequestId: `drive-${plan.offset}-${index}-${n}` });
            await Promise.all([doctor('getPatientById', patientId), doctor('getVisits', patientId), doctor('getPatientSafetyContext', patientId)]);
            await sleep(3000);
            if (visit?.id) {
                const done = await doctor('completeConsultation', {
                    encounterId: visit.id,
                    visit: {
                        symptoms: 'Fever for 2 days', diagnosis: 'Viral fever',
                        prescription: [{ medicine: 'Paracetamol 500 mg', form: 'Tab', route: 'Oral', dosage: '1 tablet', frequency: '1-0-1', duration: '3 days' }]
                    }
                });
                if (done) await desk('createInvoice', { visitId: visit.id });
            }
        }
        if (n % 5 === 0) await desk('getDashboardStats');
        await sleep(Math.max(0, plan.patientSeconds * 1000 - (Date.now() - started)));
    }
}

function host() {
    const memory = Object.fromEntries(fs.readFileSync('/proc/meminfo', 'utf8').split('\n')
        .map((l) => l.match(/^(\w+):\s+(\d+)/)).filter(Boolean).map((m) => [m[1], Number(m[2]) / 1024]));
    // user nice system idle iowait irq softirq steal
    const cpu = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0].trim().split(/\s+/).slice(1, 9).map(Number);
    return { free: Math.round(memory.MemAvailable), swap: Math.round(memory.SwapTotal - memory.SwapFree), cpu };
}

// Stops the run if the public demo slows down or memory runs short.
async function guard(plan) {
    let lastAnswer = Date.now();
    const recent = [];
    while (!finished && !stopped) {
        if (plan.demoUrl) {
            const started = performance.now();
            try {
                const response = await fetch(`${plan.demoUrl}/api/server/hello`, { headers: HEADERS, signal: AbortSignal.timeout(10_000) });
                await response.arrayBuffer();
                if (!response.ok) throw new Error('not ok');
                const ms = performance.now() - started;
                record('public demo', ms);
                recent.push(ms);
                if (recent.length > 30) recent.shift();
                lastAnswer = Date.now();
                if (recent.length === 30 && percentile(recent, 0.5) > plan.demoLimitMs) stopped = 'the public demo slowed down';
            } catch {
                failed('public demo', 'no answer');
                // Its hourly reset takes less than this.
                if (Date.now() - lastAnswer > 90_000) stopped = 'the public demo stopped answering';
            }
        }
        const now = host();
        samples.push(now);
        if (now.free < plan.minFreeMb) stopped = `only ${now.free} MB of memory was free`;
        await sleep(2000);
    }
}

async function main() {
    const plan = JSON.parse(fs.readFileSync(0, 'utf8'));
    plan.offset = Math.floor(Math.random() * plan.patients);
    const before = host();
    const watching = guard(plan);
    // Everyone arrives within the same minute.
    const clinics = await Promise.all(plan.clinics.map(async (clinic, index) => {
        await sleep((index * 60_000) / plan.clinics.length);
        return { clinic, staff: await signIn(clinic, plan.password) };
    }));
    const ready = clinics.filter((c) => c.staff);
    const until = Date.now() + plan.seconds * 1000;
    const work = Promise.all(ready.flatMap(({ clinic, staff }, index) => [
        ...Object.values(staff).map((person) => listen(clinic, person, until)),
        ...Object.values(staff).map((person) => screen(person, until)),
        patients(staff, index, plan, until)
    ]));
    // The open streams do not keep a stopped run going.
    await Promise.race([work, (async () => { while (!stopped && Date.now() < until + 40_000) await sleep(1000); })()]);
    finished = true;
    await watching;

    const after = host();
    const delta = after.cpu.map((value, i) => value - before.cpu[i]);
    const total = delta.reduce((a, b) => a + b, 0) || 1;
    const percent = (value) => Math.round((100 * value) / total);
    const requests = [...times].filter(([name]) => !['public demo', 'sign in', 'join a computer'].includes(name)).flatMap(([, list]) => list);
    console.log(JSON.stringify({
        stopped,
        clinicsSignedIn: ready.length,
        all: summary(requests),
        methods: Object.fromEntries([...times].map(([name, list]) => [name, summary(list)])),
        errors: Object.fromEntries(errors),
        host: {
            cpuBusyPercent: percent(total - delta[3] - delta[4]),
            cpuStealPercent: percent(delta[7]),
            lowestFreeMb: Math.min(...samples.map((s) => s.free)),
            swapUsedMb: Math.max(...samples.map((s) => s.swap))
        }
    }));
    process.exit(stopped ? 3 : 0);
}

main().catch((error) => { console.error(`drive: ${error.message || error}`); process.exit(1); });
