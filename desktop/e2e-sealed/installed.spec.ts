import { _electron as electron, ElectronApplication, expect, Page, test } from '@playwright/test';
import { ChildProcess, execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const desktop = path.join(__dirname, '..');
const PORT = 3913;
const PASSWORD = 'a long made-up password';

let data: string;
let journal: ChildProcess;
let running: ElectronApplication | null = null;

test.beforeEach(async () => {
    data = fs.mkdtempSync(path.join(os.tmpdir(), 'sealed-desktop-'));
    journal = spawn('node', ['dist/sealed-tools/journal.js'], {
        cwd: desktop, stdio: 'inherit',
        env: { ...process.env, NALAMDESK_SEALED_RECORDS: '1', NALAMDESK_SEALED_DATA: data, NALAMDESK_SEALED_PORT: String(PORT) }
    });
    await expect.poll(() => fetch(`http://localhost:${PORT}`).then((r) => r.status, () => 0)).toBe(404);
});

/** Stops the journal and waits for it, so that the next test's can have the port. */
async function stopJournal() {
    if (!journal || journal.exitCode !== null || journal.signalCode !== null) return;
    const gone = new Promise((resolve) => journal.once('exit', resolve));
    journal.kill();
    await gone;
}

test.afterEach(async () => {
    // A test that failed left its app open.
    await running?.close().catch(() => undefined);
    running = null;
    await stopJournal();
    fs.rmSync(data, { recursive: true, force: true });
});

async function start(more: Record<string, string> = {}) {
    const env: Record<string, string> = {
        ...process.env as Record<string, string>,
        NALAMDESK_E2E_USER_DATA: path.join(data, 'computer'),
        NALAMDESK_SEALED_RECORDS: '1',
        NALAMDESK_SEALED_SERVICE: `http://localhost:${PORT}`,
        ...more
    };
    delete env['ELECTRON_RUN_AS_NODE'];
    // A shared runner gives Chromium no sandbox of its own.
    const app = await electron.launch({ executablePath: process.env['NALAMDESK_APP']!, args: ['--no-sandbox', `--user-data-dir=${path.join(data, 'computer')}`], env });
    running = app;
    const page = await app.firstWindow();
    page.on('console', (message) => console.log(`[desktop] ${message.type()}: ${message.text()}`));
    return { app, page };
}

/**
 * The connector, a second device in the app's main process. It stands in for a
 * keychain: a CI runner has none that the app will trust.
 */
type Ask = { step: 'request' } | { step: 'join'; code: string } | { step: 'open' } | { step: 'look' } | { step: 'close' };

const connector = (app: ElectronApplication, ask: Ask) => app.evaluate(async (_electron, { ask, dir, service }) => {
    const main = process.mainModule!;
    // Asked of the app itself: an AppImage mounts its files somewhere new each run.
    const module = await main.require(`${_electron.app.getAppPath()}/dist/main/sealed/connector.js`).loadConnector();
    const keys = { protect: (b: Buffer) => Buffer.from(b.map((x) => x ^ 0x5a)), unprotect: (b: Buffer) => Buffer.from(b.map((x) => x ^ 0x5a)) };
    const held = globalThis as any;
    if (ask.step === 'request') return module.joinRequest(dir, keys);
    if (ask.step === 'join') return module.acceptJoinCode(dir, keys, ask.code);
    if (ask.step === 'open') held.connector = await module.openConnector({ dir, keyStore: keys, service });
    if (ask.step === 'close') return held.connector.close();
    const patients = await held.connector.call('getPatients', [''], { userId: 0, facilityId: 1 });
    return { offline: held.connector.offline, patients: patients.length };
}, { ask, dir: path.join(data, 'connector'), service: `http://localhost:${PORT}` }) as Promise<any>;

const status = (page: Page) => page.locator('#status');
const press = (page: Page, name: string) => page.getByRole('button', { name, exact: true }).click();

/** Signs the clinic up, from a computer that has none yet. */
async function signUp(page: Page) {
    await expect(status(page)).toHaveText('This browser is not part of a clinic.');
    const invite = execFileSync('node', ['dist/sealed-tools/invite.js', '--data', data], { cwd: desktop, encoding: 'utf8' }).trim();
    await page.locator('#invite').fill(invite);
    await page.locator('#admin-name').fill('Dr. Test');
    await page.locator('#admin-username').fill('doctor');
    await page.locator('#admin-password').fill(PASSWORD);
    await page.locator('#accept-terms').check();
    await press(page, 'Start');
    await expect(status(page)).toHaveText('Open. Sign in.');
    await press(page, 'I have written it down');
}

async function signIn(page: Page) {
    await page.locator('#username').fill('doctor');
    await page.locator('#password').fill(PASSWORD);
    await press(page, 'Sign in');
    await expect(status(page)).toHaveText('Signed in.');
}

test('the desktop app is one of the clinic\'s devices, running its own pages', async () => {
    let { app, page } = await start();
    await expect(status(page)).toHaveText('This browser is not part of a clinic.');
    expect(page.url()).toBe('nalamdesk-sealed://app/app.html');
    await signUp(page);
    await signIn(page);
    await press(page, 'Add a made-up patient');
    await expect(status(page)).toHaveText('Saved.');

    // The connector asks to join, is approved here, and follows the window's saves.
    await page.locator('#joining').fill(await connector(app, { step: 'request' }));
    await press(page, 'Approve');
    await expect(page.locator('#approved-device')).toHaveText(/^connector-[0-9a-f]{6}$/);
    await connector(app, { step: 'join', code: await page.locator('#join-code').inputValue() });
    expect(await connector(app, { step: 'open' })).toEqual({ offline: false, patients: 1 });
    await press(page, 'Add a made-up patient');
    await expect.poll(() => connector(app, { step: 'look' })).toEqual({ offline: false, patients: 2 });
    await connector(app, { step: 'close' });
    await app.close();

    // What it keeps is still there the next time, and a save it cannot send is not kept.
    ({ app, page } = await start());
    await signIn(page);
    await expect(page.locator('#patients')).toHaveText('2');
    journal.kill();
    await press(page, 'Add a made-up patient');
    await expect(status(page)).toContainText('could not be confirmed');
    await expect(page.locator('#patients')).toHaveText('2');
    // The connector opens again from its own files, with the service gone.
    expect(await connector(app, { step: 'open' })).toEqual({ offline: true, patients: 2 });
    await connector(app, { step: 'close' });
    await app.close();
});

test('the computer made the clinic computer answers its own window', async () => {
    const { app, page } = await start({ NALAMDESK_RELAY_URL: 'http://localhost:1' });
    // A runner has no keychain the app will trust, so one stands in.
    await app.evaluate(({ safeStorage }) => {
        safeStorage.isEncryptionAvailable = () => true;
        safeStorage.getSelectedStorageBackend = () => 'gnome_libsecret';
        safeStorage.encryptString = (value: string) => Buffer.from(value);
        safeStorage.decryptString = (value: Buffer) => value.toString();
    });
    await signUp(page);
    await page.getByRole('link', { name: 'Open the clinic', exact: true }).click();
    // This page has sign-in fields of the same names, so wait to be on the screens.
    await page.waitForURL(/\/screens\//);
    await page.locator('#username').fill('doctor');
    await page.locator('#password').fill(PASSWORD);
    await press(page, 'Login');
    await expect(page.getByRole('link', { name: 'Patients', exact: true }).first()).toBeVisible();

    await page.evaluate(() => { location.hash = '#/settings'; });
    await page.getByText('General', { exact: true }).click();
    await press(page, 'Use this computer');
    await expect(page.getByTestId('clinic-computer-chosen')).toContainText('which is this one');
    // The card asks the clinic computer, which answers through the same service.
    await expect(page.getByTestId('cloud-link').getByLabel('HFR facility ID')).toBeVisible();

    // And a save still gets through while both hold their streams open.
    await page.evaluate(() => { location.hash = '#/dashboard'; });
    await page.getByRole('button', { name: 'Load demo data' }).first().click();
    await page.getByRole('dialog').getByRole('button', { name: 'Load demo data' }).click();
    await expect(page.getByText('You are exploring demo data')).toBeVisible();
    await app.close();
});

test('pages that come and go leave no connection to the service behind', async () => {
    const { app, page } = await start();
    await signUp(page);
    // Each page opens a live stream, and Chromium allows the service six connections.
    for (let i = 0; i < 8; i++) {
        await page.reload();
        await expect(status(page)).toHaveText('Open. Sign in.');
    }
    await signIn(page);
    await press(page, 'Add a made-up patient');
    await expect(status(page)).toHaveText('Saved.');
    await app.close();
});
