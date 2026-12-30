/**
 * The sealed pages before anyone is signed in: signing in on a new device,
 * setting an organisation up, its recovery codes, and coming back with one.
 * Everything after that is NalamDesk's own screens. Keys and records stay in
 * the worker.
 */
import type { Standing } from '../worker/protocol';
import { RecordsClient } from '../worker/records-client';
import type { DeviceKind } from '../device/identity';
import { PRIVACY_URL, TERMS_URL } from '../../shared/terms';
import { readRecoveryCode } from '../../shared/sealed/recovery';
import { recoverySheet, recoveryText } from '../../shared/sealed/recovery-sheet';
import { apartText, entered, workName } from '../offline/banner';
import { OUTDATED, UPDATE_APP } from '../../shared/sealed/connector';
import { openScreens } from './open-screens';

const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const field = (id: string) => element<HTMLInputElement>(id).value.trim();
/** As typed: a password may begin or end with a space. */
const secret = (id: string) => element<HTMLInputElement>(id).value;
const status = (text: string, error = false) => {
    element('status').textContent = text;
    element('status').classList.toggle('error', error);
};
const view = (id: string) => {
    document.querySelectorAll<HTMLElement>('main > section').forEach((section) => { section.hidden = section.id !== id; });
};
const origin = location.origin;
const asked = new URLSearchParams(location.search);

const kind = (): DeviceKind => {
    const agent = navigator.userAgent;
    if (/Mobi/.test(agent)) return 'phone';
    return /Android|iPad|Tablet/.test(agent) ? 'tablet' : 'computer';
};

document.querySelectorAll<HTMLAnchorElement>('a.terms').forEach((link) => { link.href = TERMS_URL; });
document.querySelectorAll<HTMLAnchorElement>('a.privacy').forEach((link) => { link.href = PRIVACY_URL; });

const records = new RecordsClient('records.worker.js');
declare const __SEALED_OFFLINE__: boolean;
if (__SEALED_OFFLINE__) {
    void navigator.serviceWorker?.register('/sw.js').catch((error) => console.warn('[sealed] the pages were not kept', error));
}

let open = false;
/** An organisation made just now opens on what is left to set up. */
let made = false;
/** Who is being signed in, kept only until the screens have them. */
let credentials: { username: string; password: string } | null = null;

const CODE_STILL_LIVE = 'The recovery code you used still works until NalamDesk next opens with a connection.';

async function resume() {
    if (open) return;
    status('Opening your records…');
    // Kept on, as a phone that sleeps stops the download.
    const awake = await navigator.wakeLock?.request('screen').catch(() => null);
    try {
        await records.request('resume', { origin });
    } finally {
        void awake?.release();
        startedAt = null;
    }
    view('');
    open = true;
    status('');
}

/** When the first copy began to arrive, and how much of it was here already. */
let startedAt: { ms: number; done: number } | null = null;

const timeLeft = (seconds: number) => seconds < 60 ? 'Less than a minute left' : `About ${Math.ceil(seconds / 60)} minutes left`;

records.onDownload = ({ done, of, waiting }) => {
    startedAt ??= { ms: Date.now(), done };
    const percent = Math.floor(done / of * 100);
    const seconds = (Date.now() - startedAt.ms) / 1000;
    const arrived = done - startedAt.done;
    status('');
    view('preparing');
    element<HTMLProgressElement>('progress').value = percent;
    element('percent').textContent = `${percent}%`;
    element('progress-note').textContent = waiting ? 'Waiting for the internet. It goes on by itself.'
        : done === of ? 'Almost ready' : seconds > 3 && arrived ? timeLeft(seconds / arrived * (of - done)) : '';
};

/** On to NalamDesk itself, signed in if someone has just said who they are. */
async function enter() {
    status('Opening NalamDesk…');
    await openScreens(records, credentials, made ? 'getting-started' : 'dashboard');
    credentials = null;
}

/** Shows the page for where this browser stands. */
async function arrive(standing: Standing) {
    if (standing.state !== 'member') {
        status('');
        view('sign-in');
        return;
    }
    await resume();
    if (standing.recoveryCodes) {
        await showCodes(standing.recoveryCodes);
        return;
    }
    if (asked.has('reset')) {
        view('reset');
        return;
    }
    if (await showReview()) return;
    const now = await records.request('standing', undefined);
    if (now.state === 'member' && now.usedCodeLive) {
        status(CODE_STILL_LIVE);
        await new Promise((resolve) => setTimeout(resolve, 4000));
    }
    await enter();
}

async function showCodes(codes: string[]) {
    element('your-organisation').textContent = '…';
    // A sheet without the Organisation ID is half a sheet: nothing is saved or put away before it is known.
    element('codes-actions').hidden = true;
    element('recovery-codes').replaceChildren(...codes.map((code) => {
        const item = document.createElement('li');
        item.textContent = code;
        return item;
    }));
    view('codes');
    const organisation = await organisationId();
    element('your-organisation').textContent = organisation;
    element('codes-actions').hidden = false;
    element('copy-codes').onclick = async () => {
        const button = element('copy-codes');
        const label = 'Copy ID and codes';
        await navigator.clipboard.writeText(recoveryText(organisation, codes))
            .then(() => { button.textContent = 'Copied'; }, () => { button.textContent = 'Could not copy'; });
        setTimeout(() => { button.textContent = label; }, 2000);
    };
    element('download-codes').onclick = () => {
        const link = document.createElement('a');
        link.href = URL.createObjectURL(new Blob([recoverySheet(organisation, codes, new Date()) as BlobPart], { type: 'application/pdf' }));
        link.download = `nalamdesk-recovery-codes-${organisation}.pdf`;
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
    };
}

/** The service gives it, so this waits for a connection where it has not been fetched before. */
async function organisationId(): Promise<string> {
    for (;;) {
        try {
            const organisation = await records.request('organisation', undefined);
            status('');
            return organisation;
        } catch (error: any) {
            if (String(error.message).includes('removed from the organisation')) throw error;
            status('Your Organisation ID has not arrived yet. Check the internet connection.', true);
            await new Promise((resolve) => setTimeout(resolve, 3000));
        }
    }
}

/** Saves made without internet that did not fit, with what was entered. */
async function showReview(): Promise<boolean> {
    if (!__SEALED_OFFLINE__) return false;
    // Only someone signed in may read them.
    const rows = await records.request('review', undefined).catch(() => []);
    if (!rows.length) return false;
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
        done.type = 'button';
        done.textContent = 'Done';
        done.addEventListener('click', () => act(async () => {
            await records.request('reviewDone', { id: row.id });
            await showReview();
        }));
        item.append(title, when, lines, done);
        return item;
    }));
    view('review');
    return true;
}

/** Looks until an administrator has answered, then until this person has too. */
let looking: ReturnType<typeof setTimeout> | null = null;
let matched = false;
let allowed = false;

function stopLooking() {
    if (looking) clearTimeout(looking);
    looking = null;
}

async function letIn() {
    if (!matched || !allowed) return;
    stopLooking();
    await arrive(await records.request('finishJoin', undefined));
}

async function look() {
    await queue(async () => {
        try {
            const found = await records.request('checkJoin', undefined);
            if (found.number) {
                element('number').textContent = found.number;
                element<HTMLButtonElement>('match').disabled = matched;
            }
            allowed = found.allowed;
            await letIn();
        } catch (error) {
            stopLooking();
            credentials = null;
            view('sign-in');
            throw error;
        }
    });
    if (looking) looking = setTimeout(look, 2000);
}

async function signIn() {
    credentials = { username: field('username'), password: secret('password') };
    status('Asking to join…');
    await records.request('askJoin', { origin, organisation: field('organisation'), kind: kind() });
    // Not left typed on a shared device, behind the page that waits.
    element<HTMLInputElement>('password').value = '';
    matched = allowed = false;
    element('number').textContent = '···· ····';
    element<HTMLButtonElement>('match').disabled = true;
    element('waiting-title').textContent = `Ask an administrator to allow this ${kind()}`;
    status('');
    view('waiting');
    stopLooking();
    looking = setTimeout(look, 1000);
}

let invitation = '';

/** The link from sign-up holds the invitation, and after the # the names already given. */
function setUpByLink(invite: string) {
    invitation = invite;
    const given = new URLSearchParams(location.hash.slice(1));
    element<HTMLInputElement>('organisation-name').value = given.get('organisation') ?? '';
    element<HTMLInputElement>('admin-name').value = given.get('name') ?? '';
    // Accepted here, as nobody passes the page that asks for a code.
    document.querySelectorAll<HTMLElement>('.by-link').forEach((label) => {
        label.hidden = false;
        label.querySelector('input')!.required = true;
    });
    status('');
    view('setup');
}

/** An invitation sets an organisation up; a recovery code brings one back. */
async function useCode() {
    const code = field('entered-code');
    const recovery = await readRecoveryCode(code).then(() => true, () => false);
    if (!recovery) {
        invitation = code;
        status('');
        view('setup');
        return;
    }
    status('Checking the code…');
    const standing = await records.request('recover', { origin, code, kind: kind() });
    element<HTMLInputElement>('entered-code').value = '';
    await arrive(standing);
}

async function setUp() {
    status('Setting up…');
    const username = field('admin-username');
    const password = secret('admin-password');
    const standing = await records.request('start', {
        origin, invite: invitation, kind: kind(), clinicName: field('organisation-name'),
        admin: { name: field('admin-name'), username, password }
    });
    credentials = { username, password };
    made = true;
    element<HTMLInputElement>('admin-password').value = '';
    await arrive(standing);
}

async function restore() {
    const file = element<HTMLInputElement>('restore-file').files?.[0];
    if (!file) throw new Error('Choose the export file');
    status('Opening the file…');
    const standing = await records.request('restore', {
        origin, kind: kind(), invite: invitation,
        file: new Uint8Array(await file.arrayBuffer()), password: secret('restore-password')
    });
    for (const id of ['restore-file', 'restore-password']) element<HTMLInputElement>(id).value = '';
    await arrive(standing);
}

async function resetPassword() {
    status('Checking the code…');
    const { codeEnded } = await records.request('forgotPassword', {
        origin, code: field('reset-code'), username: field('reset-admin'), password: secret('reset-admin-password')
    });
    for (const id of ['reset-code', 'reset-admin', 'reset-admin-password']) element<HTMLInputElement>(id).value = '';
    status(`The new password is set. Sign in with it.${codeEnded ? '' : ` ${CODE_STILL_LIVE}`}`);
}

/** A removed device can be cleared, and can then ask to join afresh. */
function stopped(message: string) {
    if (message.includes('removed from the organisation')) {
        status('');
        view('removed');
    } else if (hosted && message === OUTDATED) {
        // Reloading brings nothing newer here: the pages are part of the app.
        status(UPDATE_APP, true);
    } else {
        status(`Stopped: ${message}`, true);
    }
}

/** One job at a time, in the order asked, with what went wrong said on the page. */
let tail: Promise<void> = Promise.resolve();
function queue(work: () => Promise<unknown>) {
    tail = tail.then(async () => {
        try {
            await work();
        } catch (error: any) {
            if (String(error.message).includes('removed from the organisation')) stopped(error.message);
            else if (error.message === OUTDATED) stopped(error.message);
            else status(error.message, true);
        }
    });
    return tail;
}

/** A job someone asked for: the buttons wait for it, so that no press is lost or made twice. */
let waiting = 0;
const lock = (locked: boolean) => document.querySelectorAll<HTMLButtonElement>('button:not(#match, #cancel-join)')
    .forEach((button) => { button.disabled = locked; });
function act(work: () => Promise<unknown>) {
    waiting++;
    lock(true);
    void queue(work).then(() => { if (!--waiting) lock(false); });
}

const on = (id: string, work: () => Promise<unknown>) => element(id).addEventListener('click', () => act(work));
const submit = (id: string, work: () => Promise<unknown>) => element(id).addEventListener('submit', (event) => {
    event.preventDefault();
    act(work);
});
/** Going to another page of these, with nothing left over from the last. */
const show = (id: string) => () => {
    status('');
    view(id);
};

submit('sign-in-form', signIn);
submit('code-form', useCode);
submit('setup-form', setUp);
submit('restore-form', restore);
submit('reset-form', resetPassword);
document.querySelectorAll('[data-code]').forEach((button) => button.addEventListener('click', show('code')));
document.querySelectorAll('[data-back]').forEach((button) => button.addEventListener('click', show('sign-in')));
element('from-file').addEventListener('click', show('restore'));
element('print-codes').addEventListener('click', () => window.print());
element('match').addEventListener('click', () => {
    matched = true;
    element<HTMLButtonElement>('match').disabled = true;
    status('Waiting for the administrator to press Allow…');
    act(letIn);
});
element('cancel-join').addEventListener('click', () => {
    stopLooking();
    credentials = null;
    act(async () => {
        await records.request('cancelJoin', undefined);
        show('sign-in')();
    });
});
on('wrote', async () => {
    await records.request('wroteDown', undefined);
    element('recovery-codes').replaceChildren();
    await enter();
});
on('forget', async () => {
    await records.request('forget', undefined);
    location.reload();
});

// In the desktop app, an address given on its first screen can be taken back from here.
const hosted = (globalThis as { nalamdeskHosted?: { address(): Promise<string | null>; leave(): Promise<void> } }).nalamdeskHosted;
void hosted?.address().then((address) => { element('leave-hosted').hidden = !address; });
element('leave-hosted').addEventListener('click', () => act(() => hosted!.leave()));

records.onApart = (apart) => { element('apart').textContent = apartText(apart); };
records.onAlarm = stopped;

element<HTMLInputElement>('organisation').value = asked.get('organisation') ?? '';

// Not tried on an iPhone yet, so nothing is offered there.
if (/iPhone|iPod/.test(navigator.userAgent)) {
    status('iPhone is not supported yet. Use an Android phone, a tablet or a computer.', true);
} else {
    act(async () => {
        const standing = await records.request('standing', undefined);
        const invite = asked.get('invite');
        if (standing.state !== 'member' && invite) {
            setUpByLink(invite);
            return;
        }
        await arrive(standing);
    });
}
