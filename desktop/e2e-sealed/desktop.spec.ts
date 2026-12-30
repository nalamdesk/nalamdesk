import { _electron as electron, ElectronApplication, expect, Page, test } from '@playwright/test';
import { ChildProcess, execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { arrived, inside, openSettings, press, setUpAndEnter, signInToScreens } from './helpers';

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
    const app = await electron.launch({ args: ['--no-sandbox', 'dist/main/entry.js'], cwd: desktop, env });
    running = app;
    const page = await app.firstWindow();
    page.on('console', (message) => console.log(`[desktop] ${message.type()}: ${message.text()}`));
    return { app, page };
}

const invitation = () => execFileSync('node', ['dist/sealed-tools/invite.js', '--data', data], { cwd: desktop, encoding: 'utf8' }).trim();

/** Signs the organisation up, from a computer that has none yet, and leaves it signed in. */
const signUp = (page: Page) => setUpAndEnter(page, invitation(), 'doctor', PASSWORD);

/** A runner has no keychain the app will trust, so one stands in. */
const standInKeychain = (app: ElectronApplication) => app.evaluate(({ safeStorage }) => {
    safeStorage.isEncryptionAvailable = () => true;
    safeStorage.getSelectedStorageBackend = () => 'gnome_libsecret';
    safeStorage.encryptString = (value: string) => Buffer.from(value.split('').reverse().join(''));
    safeStorage.decryptString = (value: Buffer) => value.toString().split('').reverse().join('');
});

test('the desktop app is one of the organisation\'s devices, running its own pages', async () => {
    let { app, page } = await start();
    await arrived(page);
    expect(page.url()).toBe('nalamdesk-sealed://app/app.html');
    await signUp(page);
    await app.close();

    // What it keeps is still there the next time.
    ({ app, page } = await start());
    await signInToScreens(page, 'doctor', PASSWORD);
    await app.close();
});

test('the computer made the clinic computer answers its own window', async () => {
    const { app, page } = await start({ NALAMDESK_RELAY_URL: 'http://localhost:1' });
    await standInKeychain(app);
    await signUp(page);

    await page.evaluate(() => { location.hash = '#/settings'; });
    await page.getByText('General', { exact: true }).click();
    await press(page, 'Use this computer');
    await expect(page.getByTestId('clinic-computer-chosen')).toContainText('which is this one');
    // The card asks the clinic computer, which answers through the same service.
    await expect(page.getByTestId('cloud-link').getByLabel('HFR facility ID')).toBeVisible();

    // And a save still gets through while both hold their streams open.
    await page.evaluate(() => { location.hash = '#/getting-started'; });
    await page.getByRole('button', { name: 'Load demo data' }).first().click();
    await page.getByRole('dialog').getByRole('button', { name: 'Load demo data' }).click();
    await expect(page.getByRole('button', { name: 'Remove demo data' })).toBeVisible();
    await app.close();
});

test('pages that come and go leave no connection to the service behind', async () => {
    const { app, page } = await start();
    await signUp(page);
    // Each page opens a live stream, and Chromium allows the service six connections.
    for (let i = 0; i < 8; i++) {
        await page.reload();
        await inside(page);
    }
    await openSettings(page, 'Devices');
    await expect(page.getByTestId('sealed-device')).toHaveCount(1);
    await app.close();
});

test('an address given on the first screen opens the organisation, and can be taken back', async () => {
    const computer = path.join(data, 'computer');
    const choice = path.join(computer, 'hosted-organisation.json');
    fs.mkdirSync(computer, { recursive: true });
    // As the first screen leaves it; no switch is set.
    fs.writeFileSync(choice, JSON.stringify({ service: `http://localhost:${PORT}` }));
    const { app, page } = await start({ NALAMDESK_SEALED_RECORDS: '', NALAMDESK_SEALED_SERVICE: '' });
    await arrived(page);
    expect(page.url()).toBe('nalamdesk-sealed://app/app.html');

    // The restart itself is left out: a new process would be out of this test's reach.
    await app.evaluate(({ app }) => { app.relaunch = () => undefined; });
    const gone = app.waitForEvent('close');
    await page.getByRole('button', { name: 'Stop using this hosted organisation on this computer' }).click();
    await gone;
    expect(fs.existsSync(choice)).toBe(false);
});
