/**
 * The go or no-go check, run by hand on a real phone or browser: how long a
 * first open and a save take, and whether a save that was confirmed survives
 * the browser closing.
 */
import { RecordsClient } from '../worker/records-client';
import { decodeCheckLink } from './check-link';

/** The pass marks agreed for the check. */
const FIRST_OPEN_MS = 15_000;
const SAVE_MS = 500;
const ACTOR = { userId: 1, facilityId: 1 };

const element = <T extends HTMLElement = HTMLButtonElement>(id: string) => document.getElementById(id) as T;
const status = (text: string) => { element('status').textContent = text; };
const report = (line: string) => { element('results').textContent += `${line}\n`; };
const mark = (passed: boolean) => passed ? 'PASS' : 'FAIL';

const records = new RecordsClient('records.worker.js');
records.onChange = (n) => status(`Another device saved. Now at save ${n}.`);
records.onAlarm = (message) => report(`ALARM: ${message}`);

const link = () => decodeCheckLink(location.hash);
/** Confirmed saves, remembered apart from the records themselves. */
const confirmedKey = () => `confirmed:${link().device}:${link().ticket.slice(-16)}`;
const confirmed = (): string[] => JSON.parse(localStorage.getItem(confirmedKey()) ?? '[]');

function mobile(): string {
    const random = crypto.getRandomValues(new Uint32Array(1))[0] % 100_000_000;
    return `7${String(random).padStart(8, '0')}1`;
}

async function save(): Promise<number> {
    const number = mobile();
    const started = performance.now();
    await records.request('call', {
        method: 'savePatient', args: [{ name: `Check ${number}`, age: 40, gender: 'Female', mobile: number }], actor: ACTOR
    });
    const took = performance.now() - started;
    localStorage.setItem(confirmedKey(), JSON.stringify([...confirmed(), number]));
    return took;
}

async function open() {
    status('Opening…');
    const { device, signingKey, boxKey, ticket } = link();
    // Not waited for: Firefox asks the person first, and may never be answered.
    void navigator.storage?.persist?.()
        .then((kept) => report(`Storage kept by the browser: ${kept ? 'yes' : 'not promised'}`), () => undefined);
    const started = performance.now();
    const opened = await records.request('open', { origin: location.origin, ticket, device, signingKey, boxKey });
    const took = Math.round(performance.now() - started);
    const first = 'download' in opened.timings;
    report(`Browser: ${navigator.userAgent}`);
    report(`Device: ${device}`);
    report(`${first ? 'First' : 'Later'} open: ${took} ms for ${(opened.databaseBytes / 1e6).toFixed(1)} MB${first ? `, ${mark(took < FIRST_OPEN_MS)} (under ${FIRST_OPEN_MS / 1000} s)` : ''}${opened.offline ? ', without the service' : ''}`);
    report(`Steps: ${JSON.stringify(opened.timings)}`);
    for (const id of ['save', 'loop', 'verify']) element(id).disabled = false;
    status('Open.');
}

async function tenSaves() {
    const times: number[] = [];
    for (let i = 1; i <= 10; i++) {
        status(`Saving ${i} of 10…`);
        times.push(await save());
    }
    times.sort((a, b) => a - b);
    const median = Math.round((times[4] + times[5]) / 2);
    const worst = Math.round(times[9]);
    report(`Ten saves: median ${median} ms, slowest ${worst} ms, ${mark(worst < SAVE_MS)} (each under ${SAVE_MS} ms)`);
    status('Open.');
}

async function saveUntilClosed() {
    for (;;) {
        await save();
        status(`${confirmed().length} saves confirmed. Close the browser now.`);
    }
}

async function verify() {
    status('Checking…');
    const missing: string[] = [];
    const numbers = confirmed();
    for (const number of numbers) {
        const found = await records.request('call', { method: 'getPatients', args: [number], actor: ACTOR }) as unknown[];
        if (!found.length) missing.push(number);
    }
    const level = await records.request('fingerprint', undefined);
    report(`Confirmed saves present: ${numbers.length - missing.length} of ${numbers.length}, ${mark(missing.length === 0)}`);
    report(`At save ${level.n}, records hash ${level.database.slice(0, 12)}`);
    status('Open.');
}

/** One job at a time, so that Check never counts while saves are still landing. */
async function alone(work: () => Promise<void>) {
    const buttons = ['save', 'loop', 'verify'].map((id) => element(id));
    for (const button of buttons) button.disabled = true;
    try {
        await work();
    } finally {
        for (const button of buttons) button.disabled = false;
    }
}

const on = (id: string, work: () => Promise<void>) => element(id).addEventListener('click', () => {
    work().catch((error) => {
        report(`ERROR: ${error.message}`);
        status('Something failed.');
    });
});

on('open', async () => {
    element('open').disabled = true;
    try {
        await open();
    } catch (error) {
        element('open').disabled = false;
        throw error;
    }
});
on('save', () => alone(tenSaves));
on('loop', () => alone(saveUntilClosed));
on('verify', () => alone(verify));
on('copy', () => navigator.clipboard.writeText(element('results').textContent ?? ''));
