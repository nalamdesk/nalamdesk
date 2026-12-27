/**
 * The screens that make a browser one of a clinic's devices: starting a clinic,
 * joining one by scanning, the recovery code, and adding and removing devices.
 * Keys and records stay in the worker.
 */
import { toCanvas } from 'qrcode';
import type { Standing } from '../worker/protocol';
import { RecordsClient } from '../worker/records-client';
import type { DeviceKind } from '../device/identity';
import { PRIVACY_URL, TERMS_URL } from '../../shared/terms';
import { scan } from './scan';
import { apartText, entered, workName } from '../offline/banner';

const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const field = (id: string) => element<HTMLInputElement>(id).value.trim();
const status = (text: string) => { element('status').textContent = text; };
const show = (id: string, shown = true) => { element(id).hidden = !shown; };
const kind = () => element<HTMLSelectElement>('kind').value as DeviceKind;
const origin = location.origin;

element<HTMLAnchorElement>('terms-link').href = TERMS_URL;
element<HTMLAnchorElement>('privacy-link').href = PRIVACY_URL;

const records = new RecordsClient('records.worker.js');
declare const __SEALED_OFFLINE__: boolean;
if (__SEALED_OFFLINE__) {
    void navigator.serviceWorker?.register('/sw.js').catch((error) => console.warn('[sealed] the pages were not kept', error));
}
let open = false;
/** The signed-in person's role, or null. */
let role: string | null = null;

async function code(canvas: string, text: string) {
    try {
        await toCanvas(element<HTMLCanvasElement>(canvas), text, { errorCorrectionLevel: 'L', margin: 2 });
        show(canvas);
    } catch {
        show(canvas, false); // too long for a QR code: copy it instead
    }
}

const CODE_STILL_LIVE = 'The recovery code you used still works until NalamDesk next opens with a connection.';

/** Shows the screen for where this browser stands, opening the records if it can. */
async function arrive(standing: Standing) {
    show('none', standing.state === 'none');
    show('waiting', standing.state === 'waiting');
    show('open-clinic', standing.state === 'member');
    show('member', standing.state === 'member' && !!role);
    show('sign-in', standing.state === 'member' && open && !role);
    show('recovery', standing.state === 'member' && !!standing.recoveryCodes);
    if (standing.state === 'none') status('This browser is not part of a clinic.');
    if (standing.state === 'waiting') {
        status(`Waiting to be approved as ${standing.device}.`);
        element<HTMLTextAreaElement>('request').value = standing.request;
        await code('request-qr', standing.request);
    }
    if (standing.state !== 'member') return;
    element('recovery-codes').replaceChildren(...(standing.recoveryCodes ?? []).map((recoveryCode) => {
        const item = document.createElement('li');
        item.textContent = recoveryCode;
        return item;
    }));
    if (!open) {
        status('Opening…');
        const { offline } = await records.request('resume', { origin });
        open = true;
        show('sign-in');
        const without = __SEALED_OFFLINE__ ? 'saves stay on this device until it is back' : 'saves will not work';
        const { usedCodeLive } = await records.request('standing', undefined) as { usedCodeLive?: boolean };
        const opened = offline ? `Open, without the service: ${without}. Sign in.` : 'Open. Sign in.';
        status(usedCodeLive ? `${opened} ${CODE_STILL_LIVE}` : opened);
    }
}

async function signIn() {
    const password = element<HTMLInputElement>('password').value;
    const newPassword = element('change').hidden ? undefined : element<HTMLInputElement>('new-password').value;
    status('Signing in…');
    const result = await records.request('signIn', { username: field('username'), password, newPassword });
    if ('mustChangePassword' in result) {
        show('change');
        status('That password was temporary. Choose your own, then sign in again.');
        return;
    }
    role = result.staff.role;
    for (const id of ['password', 'new-password']) element<HTMLInputElement>(id).value = '';
    show('change', false);
    show('sign-in', false);
    element('who').textContent = `${result.staff.name}, ${role}`;
    show('admin', role === 'admin');
    await refresh();
    show('member');
    status('Signed in.');
}

async function signOut() {
    await records.request('signOut', undefined);
    // A fresh page holds nothing the last person saw.
    location.reload();
}

/** A secret is cleared from its box once it has been used. */
const take = (id: string) => {
    const input = element<HTMLInputElement>(id);
    const value = input.value;
    input.value = '';
    return value;
};

async function resetPassword() {
    status('Resetting…');
    const username = field('reset-username');
    await records.request('resetPassword', { username, temporary: element<HTMLInputElement>('reset-password').value });
    take('reset-password');
    element<HTMLInputElement>('reset-username').value = '';
    status(`${username} can sign in with the temporary password, and then chooses their own.`);
}

async function forgotPassword() {
    status('Checking the code…');
    const password = element<HTMLInputElement>('reset-admin-password').value;
    const { codeEnded } = await records.request('forgotPassword', { origin, code: field('reset-code'), username: field('reset-admin'), password });
    for (const id of ['reset-code', 'reset-admin', 'reset-admin-password']) take(id);
    status(`The new password is set. Sign in with it.${codeEnded ? '' : ` ${CODE_STILL_LIVE}`}`);
}

/** Hands the browser a file to keep. */
function save(name: string, content: BlobPart, type: string) {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([content], { type }));
    link.download = name;
    link.click();
    // The download reads the address after the click returns.
    setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
}

const today = () => new Date().toISOString().slice(0, 10);

async function exportRecords() {
    status('Exporting…');
    const file = await records.request('exportRecords', { password: element<HTMLInputElement>('export-password').value });
    take('export-password');
    save(`nalamdesk-records-${today()}.ndexport`, file, 'application/octet-stream');
    await refresh();
    status('The export file is in your downloads.');
}

async function accessLog() {
    const csv = await records.request('accessLog', undefined);
    // The mark at the start tells a spreadsheet the names are UTF-8.
    save(`nalamdesk-access-log-${today()}.csv`, `\ufeff${csv}`, 'text/csv;charset=utf-8');
    await refresh();
    status('The access log is in your downloads.');
}

async function restore() {
    const file = element<HTMLInputElement>('restore-file').files?.[0];
    if (!file) throw new Error('Choose the export file');
    status('Opening the file…');
    const standing = await records.request('restore', {
        origin, kind: kind(), invite: field('restore-invite'),
        file: new Uint8Array(await file.arrayBuffer()), password: element<HTMLInputElement>('restore-password').value
    });
    for (const id of ['restore-invite', 'restore-file', 'restore-password']) take(id);
    await arrive(standing);
}

async function addStaff() {
    status('Adding…');
    await records.request('call', {
        method: 'saveUser',
        args: [{ name: field('staff-name'), username: field('staff-username'), password: element<HTMLInputElement>('staff-password').value, role: field('staff-role') }]
    });
    for (const id of ['staff-name', 'staff-username', 'staff-password']) element<HTMLInputElement>(id).value = '';
    await refresh();
    status('Added.');
}

/** Saves made without internet that did not fit, with what was entered. */
async function showReview() {
    const rows = await records.request('review', undefined);
    show('review', rows.length > 0);
    element('review-list').replaceChildren(...rows.map((row) => {
        const item = document.createElement('li');
        const title = document.createElement('strong');
        title.textContent = row.patient ? `${workName(row.method)} for ${row.patient}` : workName(row.method);
        const when = document.createElement('span');
        when.textContent = `, ${new Date(row.saved_at).toLocaleString()}${row.by ? `, by ${row.by}` : ''}`;
        const lines = document.createElement('ul');
        lines.replaceChildren(...entered(row.details).map((line) => {
            const one = document.createElement('li');
            one.textContent = line;
            return one;
        }));
        const done = document.createElement('button');
        done.textContent = 'Done';
        done.addEventListener('click', () => act(async () => {
            await records.request('reviewDone', { id: row.id });
            await showReview();
        }));
        item.append(title, when, lines, done);
        return item;
    }));
}

async function refresh() {
    if (!role) return;
    const { n, code: digits } = await records.request('checkCode', undefined);
    element('save-number').textContent = String(n);
    element('check-code').textContent = digits;
    const found = await records.request('call', { method: 'getPatients', args: [''] }) as unknown[];
    element('patients').textContent = String(found.length);
    await showReview();
    const { clinic, self, current, names } = await records.request('devices', undefined);
    element('clinic-number').textContent = clinic;
    element('self').textContent = names[self] ? `${names[self]} (${self})` : self;
    if (role !== 'admin') return;
    const users = await records.request('call', { method: 'getUsers', args: [] }) as Array<{ name: string; username: string; role: string }>;
    element('staff').replaceChildren(...users.map((user) => {
        const item = document.createElement('li');
        item.textContent = `${user.name} (${user.username}), ${user.role}`;
        return item;
    }));
    element('devices').replaceChildren(...current.map((device) => {
        const item = document.createElement('li');
        const shown = names[device] ?? device;
        item.textContent = [names[device] ? `${names[device]} (${device})` : device, device === self ? '(this one)' : ''].join(' ') + ' ';
        const name = document.createElement('input');
        name.value = names[device] ?? '';
        name.maxLength = 40;
        name.setAttribute('aria-label', `Name for ${device}`);
        const keep = document.createElement('button');
        keep.textContent = 'Save name';
        keep.setAttribute('aria-label', `Save the name of ${device}`);
        keep.addEventListener('click', () => act(() => nameDevice(device, name.value)));
        item.append(name, ' ', keep);
        if (device !== self) {
            const remove = document.createElement('button');
            remove.textContent = 'Remove';
            remove.setAttribute('aria-label', `Remove ${shown}`);
            remove.addEventListener('click', () => act(() => removeDevice(device, shown, remove)));
            item.append(' ', remove);
        }
        return item;
    }));
}

async function nameDevice(device: string, name: string) {
    await records.request('nameDevice', { device, name });
    await refresh();
    status('Name saved.');
}

/** Asks twice, on the button itself: a removal cannot be undone. */
async function removeDevice(device: string, shown: string, button: HTMLButtonElement) {
    if (!button.dataset['sure']) {
        button.dataset['sure'] = 'yes';
        button.textContent = 'Press again to remove for good';
        status(`${shown} will get nothing new. It keeps the records it already holds.`);
        return;
    }
    status(`Removing ${shown}…`);
    await records.request('remove', { device });
    await refresh();
    status(`${shown} is removed.`);
}

async function replaceRecovery() {
    status('Making new codes…');
    try {
        await records.request('replaceRecovery', { password: take('recovery-password') });
    } finally {
        // Shown even if old ones could not be ended: the new ones already work.
        await arrive(await records.request('standing', undefined));
    }
    status('Save the new codes. The old ones no longer work.');
}

async function addPatient() {
    const random = crypto.getRandomValues(new Uint32Array(1))[0] % 100_000_000;
    const mobile = `7${String(random).padStart(8, '0')}2`;
    status('Saving…');
    await records.request('call', { method: 'savePatient', args: [{ name: `Made up ${mobile}`, age: 40, gender: 'Female', mobile }] });
    await refresh();
    status('Saved.');
}

async function approve() {
    status('Approving…');
    const { device, ticket, unnamed } = await records.request('approve', { request: field('joining'), name: field('joining-name') });
    element('approved-device').textContent = device;
    element<HTMLInputElement>('joining-name').value = '';
    element<HTMLTextAreaElement>('join-code').value = ticket;
    element<HTMLTextAreaElement>('joining').value = '';
    await code('join-qr', ticket);
    show('approved');
    await refresh();
    status(unnamed ? `${device} is approved, but not named: ${unnamed}` : `${device} is approved.`);
}

function forgetJoinCode() {
    element<HTMLTextAreaElement>('join-code').value = '';
    const canvas = element<HTMLCanvasElement>('join-qr');
    canvas.width = canvas.height = 0;
    show('approved', false);
}

/** One job at a time, in the order asked, with what went wrong said on the screen. */
let tail: Promise<void> = Promise.resolve();
function queue(work: () => Promise<unknown>) {
    tail = tail.then(async () => {
        try {
            await work();
        } catch (error: any) {
            if (String(error.message).includes('removed from the clinic')) stopped(error.message);
            else status(error.message);
        }
    });
    return tail;
}

/** A job someone asked for: the buttons wait for it, so that no press is lost or made twice. */
let asked = 0;
const lock = (locked: boolean) => document.querySelectorAll<HTMLButtonElement>('button:not(#stop-scan)')
    .forEach((button) => { button.disabled = locked; });
function act(work: () => Promise<unknown>) {
    asked++;
    lock(true);
    void queue(work).then(() => { if (!--asked) lock(false); });
}

const on = (id: string, work: () => Promise<unknown>) => element(id).addEventListener('click', () => act(work));
const accepted = () => element<HTMLInputElement>('accept-terms').checked;
const ifAccepted = (work: () => Promise<unknown>) => () => {
    if (!accepted()) {
        status('Accept the terms first.');
        return Promise.resolve();
    }
    return work();
};
const go = async (work: () => Promise<Standing>, saying: string) => {
    status(saying);
    await arrive(await work());
};

on('ask', ifAccepted(() => go(() => records.request('askToJoin', { kind: kind() }), 'Making keys…')));
on('start', ifAccepted(() => go(async () => {
    const password = element<HTMLInputElement>('admin-password');
    const admin = { name: field('admin-name'), username: field('admin-username'), password: password.value };
    const clinicName = field('clinic-name').trim();
    if (!clinicName) throw new Error('Give the clinic\u2019s name');
    const standing = await records.request('start', { origin, invite: field('invite'), kind: kind(), admin, clinicName });
    password.value = '';
    return standing;
}, 'Starting the clinic…')));
on('enter', signIn);
on('leave', signOut);
on('add-staff', addStaff);
on('export', exportRecords);
on('access-log', accessLog);
on('restore', ifAccepted(restore));
on('reset', resetPassword);
on('forgot', forgotPassword);
on('recover', ifAccepted(() => go(() => records.request('recover', { origin, code: field('code'), kind: kind() }), 'Checking the code…')));
on('join', () => {
    // A waiting device already accepted when it asked to join.
    if (!element('none').hidden && !accepted()) {
        status('Accept the terms first.');
        return Promise.resolve();
    }
    return go(() => records.request('join', { ticket: field('ticket') }), 'Joining…');
});
on('wrote', async () => {
    await records.request('wroteDown', undefined);
    element('recovery-codes').replaceChildren();
    show('recovery', false);
});
on('add-patient', addPatient);
on('replace-recovery', replaceRecovery);
on('approve', approve);
on('done', async () => forgetJoinCode());

let stopScan: AbortController | null = null;
element('stop-scan').addEventListener('click', () => stopScan?.abort());
document.querySelectorAll<HTMLButtonElement>('button.scan').forEach((button) => {
    button.addEventListener('click', () => act(async () => {
        stopScan = new AbortController();
        show('camera');
        try {
            const found = await scan(element<HTMLVideoElement>('video'), stopScan.signal);
            if (found) {
                element<HTMLTextAreaElement>(button.dataset['into']!).value = found;
                status('Read. Check it, then press the button below it.');
            }
        } finally {
            show('camera', false);
        }
    }));
});

/** A removed device can be cleared, and can then ask to join afresh. */
const stopped = (message: string) => {
    status(`STOPPED: ${message}`);
    if (message.includes('removed from the clinic')) {
        show('member', false);
        show('open-clinic', false);
        show('removed');
    }
};
on('forget', async () => {
    await records.request('forget', undefined);
    location.reload();
});

records.onChange = () => void queue(refresh);
records.onApart = (apart) => {
    const text = apartText(apart);
    element('apart').textContent = text;
    show('apart', !!text);
};
records.onAlarm = stopped;

// Not tried on an iPhone yet, so nothing is offered there.
if (/iPhone|iPod/.test(navigator.userAgent)) {
    status('iPhone is not supported yet. Use an Android phone, a tablet or a computer.');
} else {
    act(async () => arrive(await records.request('standing', undefined)));
}
