import { Browser, expect, Page, test } from '@playwright/test';
import { ChildProcess, execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { FAKE_CODE, fakeCloud } from '../src/sealed/testing/fake-cloud';

const desktop = path.join(__dirname, '..');
const PORT = 3916;
const origin = `http://localhost:${PORT}`;
const PASSWORD = 'a long made-up password';
const PATIENT = 'Booked Testpatient';

let data: string;
let journal: ChildProcess;
let cloud: Awaited<ReturnType<typeof fakeCloud>>;
/** The desktop app's hold on its connector, run here on Node as the app runs it. */
let host: any;

test.beforeAll(async () => {
    data = fs.mkdtempSync(path.join(os.tmpdir(), 'sealed-booking-'));
    journal = spawn('node', ['dist/sealed-tools/journal.js'], {
        cwd: desktop, stdio: 'inherit',
        env: { ...process.env, NALAMDESK_SEALED_RECORDS: '1', NALAMDESK_SEALED_DATA: data, NALAMDESK_SEALED_PORT: String(PORT), NALAMDESK_SEALED_WEB: 'dist/sealed-web' }
    });
    await expect.poll(() => fetch(origin).then((r) => r.status, () => 0)).toBe(200);
    cloud = await fakeCloud();
    // It stands in for a keychain: a CI runner has none that the app will trust.
    const keys = { protect: (b: Buffer) => Buffer.from(b.map((x) => x ^ 0x5a)), unprotect: (b: Buffer) => Buffer.from(b.map((x) => x ^ 0x5a)) };
    const built = (name: string) => require(path.join(desktop, 'dist/main/sealed', name));
    host = built('connector-host.js').connectorHost({
        dir: path.join(data, 'connector'), keyStore: keys, service: origin, name: 'Front desk computer',
        load: built('connector.js').loadConnector, aheadSeconds: 0,
        cloud: { relayUrl: cloud.url, bookingUrl: cloud.url, appVersion: '0.0.0' }
    });
});

test.afterAll(async () => {
    await host?.close();
    await cloud?.close();
    journal?.kill();
    fs.rmSync(data, { recursive: true, force: true });
});

const invitation = () => execFileSync('node', ['dist/sealed-tools/invite.js', '--data', data], { cwd: desktop, encoding: 'utf8' }).trim();
const press = (page: Page, name: string) => page.getByRole('button', { name, exact: true }).click();
const status = (page: Page) => page.locator('#status');

/** A browser of its own, as another machine would be. */
async function machine(browser: Browser, name: string, desktopApp = false) {
    const context = await browser.newContext();
    if (desktopApp) {
        // What the desktop app's preload gives its own pages, answered by the host above.
        await context.exposeFunction('connectorAsk', (op: 'request' | 'join' | 'status' | 'stop', arg?: string) => host[op](arg));
        await context.addInitScript(() => {
            const ask = (op: string, arg?: string) => (window as any).connectorAsk(op, arg);
            (window as any).nalamdeskConnector = {
                request: () => ask('request'), join: (code: string) => ask('join', code), status: () => ask('status'), stop: () => ask('stop')
            };
        });
    }
    const page = await context.newPage();
    // A step that never happens fails on its own line, not at the end of the test.
    page.setDefaultTimeout(30_000);
    page.on('console', (message) => console.log(`[${name}] ${message.type()}: ${message.text()}`));
    page.on('pageerror', (error) => console.log(`[${name}] page error: ${error.message}`));
    await page.goto(`${origin}/app.html`);
    await expect(status(page)).toHaveText('This browser is not part of a clinic.');
    return page;
}

async function openClinic(page: Page) {
    await page.getByRole('link', { name: 'Open the clinic', exact: true }).click();
    // This page has sign-in fields of the same names, so wait to be on the screens.
    await page.waitForURL(/\/screens\//);
    await page.locator('#username').fill('doctor');
    await page.locator('#password').fill(PASSWORD);
    await press(page, 'Login');
    await expect(page.getByRole('link', { name: 'Patients', exact: true }).first()).toBeVisible();
}

const sidebar = (page: Page, name: string) => page.getByRole('link', { name, exact: true }).first().click();

test('a request booked online appears on a second browser, which accepts it', async ({ browser }) => {
    test.setTimeout(300_000);
    const first = await machine(browser, 'computer', true);
    await first.locator('#invite').fill(invitation());
    await first.locator('#clinic-name').fill('Test Clinic');
    await first.locator('#admin-name').fill('Dr. Test');
    await first.locator('#admin-username').fill('doctor');
    await first.locator('#admin-password').fill(PASSWORD);
    await first.locator('#accept-terms').check();
    await press(first, 'Start');
    await expect(status(first)).toHaveText('Open. Sign in.');
    await press(first, 'I have written it down');
    await first.locator('#username').fill('doctor');
    await first.locator('#password').fill(PASSWORD);
    await press(first, 'Sign in');
    await expect(status(first)).toHaveText('Signed in.');

    const second = await machine(browser, 'second');
    await second.locator('#accept-terms').check();
    await press(second, 'Ask to join');
    await expect(status(second)).toContainText('Waiting to be approved');
    await first.locator('#joining').fill(await second.locator('#request').inputValue());
    await press(first, 'Approve');
    await expect(first.locator('#approved')).toBeVisible();
    await second.locator('#ticket').fill(await first.locator('#join-code').inputValue());
    await press(second, 'Join');
    await expect(status(second)).toHaveText('Open. Sign in.');

    // The clinic computer is chosen, paired and listed from its own window.
    await openClinic(first);
    await sidebar(first, 'Settings');
    await press(first, 'General');
    await first.getByTestId('clinic-computer').getByRole('button', { name: 'Use this computer', exact: true }).click();
    await expect(first.getByTestId('clinic-computer-chosen')).toContainText('which is this one');
    await first.locator('#cloud-hfr').fill('IN3310000001');
    await first.locator('#cloud-label').fill('Front desk');
    await first.getByTestId('cloud-link-terms').check();
    await press(first, 'Request pairing');
    await first.locator('#cloud-code').fill(FAKE_CODE);
    await press(first, 'Pair');
    await expect(first.getByTestId('cloud-link')).toContainText('Paired as');
    await first.getByRole('checkbox', { name: 'Online booking' }).click();
    await first.getByPlaceholder('Clinic name (public)').fill('Made-up Clinic');
    await first.getByPlaceholder('City').fill('Madurai');
    await press(first, 'List clinic');
    await expect(first.getByRole('checkbox', { name: 'Online booking' })).toBeChecked();

    const two = (n: number) => String(n).padStart(2, '0');
    const next = new Date(Date.now() + 86_400_000);
    const date = `${next.getFullYear()}-${two(next.getMonth() + 1)}-${two(next.getDate())}`;
    await sidebar(first, 'Online Booking');
    await expect(first.getByRole('heading', { name: 'Online Booking Management', exact: true })).toBeVisible();
    await expect(first.getByTestId('booking-setup-banner')).toBeHidden();
    await first.locator('input[type="date"]').first().fill(date);
    await press(first, '10:00');
    await press(first, 'Update Availability');
    await expect(first.getByText(`Slots for ${date} are now published.`)).toBeVisible();

    cloud.book({ ref: '7K3P9QXA2B4M', name: PATIENT, phone: '9333300000', date, time: '10:00', reason: 'Fever' });
    await openClinic(second);
    await sidebar(second, 'Online Booking');
    // The clinic computer fetches the mail when asked, as here, or when the relay rings.
    await second.getByTitle('Refresh').click();
    await expect(second.getByRole('heading', { name: PATIENT })).toBeVisible();
    await expect(first.getByRole('heading', { name: PATIENT })).toBeVisible();
    await press(second, 'Accept');
    await second.getByRole('dialog').getByRole('button', { name: 'Accept', exact: true }).click();
    await expect(second.getByText(`Appointment created for ${PATIENT}.`)).toBeVisible();
    await expect(second.getByText('No pending requests.')).toBeVisible();
    await expect(first.getByText('No pending requests.')).toBeVisible();
    expect(cloud.decisions.get('7K3P9QXA2B4M')).toBe('ACCEPTED');
    expect(cloud.waiting()).toEqual([]);
});
