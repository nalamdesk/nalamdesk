import { Browser, expect, Page, test } from '@playwright/test';
import { ChildProcess, execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { FAKE_CODE, fakeCloud } from '../src/sealed/testing/fake-cloud';
import { letIn, press, setUpAndEnter } from './helpers';

const desktop = path.join(__dirname, '..');
const PORT = 3918;
/** The pages were built to call it here (playwright.sealed.config.ts). */
const CLOUD_PORT = 3917;
const origin = `http://localhost:${PORT}`;
const PASSWORD = 'a long made-up password';
const HFR = 'IN3310000001';
const PATIENT = 'Booked Testpatient';
const VISITOR = 'Counter Testpatient';

let data: string;
let journal: ChildProcess;
let cloud: Awaited<ReturnType<typeof fakeCloud>>;

test.beforeAll(async () => {
    data = fs.mkdtempSync(path.join(os.tmpdir(), 'sealed-browser-cloud-'));
    cloud = await fakeCloud(CLOUD_PORT);
    journal = spawn('node', ['dist/sealed-tools/journal.js'], {
        cwd: desktop, stdio: 'inherit',
        env: {
            ...process.env, NALAMDESK_SEALED_RECORDS: '1', NALAMDESK_SEALED_DATA: data, NALAMDESK_SEALED_PORT: String(PORT),
            NALAMDESK_SEALED_WEB: 'dist/sealed-web', NALAMDESK_RELAY_URL: cloud.url, NALAMDESK_BOOKING_API_URL: cloud.url
        }
    });
    await expect.poll(() => fetch(origin).then((r) => r.status, () => 0)).toBe(200);
});

test.afterAll(async () => {
    await cloud?.close();
    journal?.kill();
    fs.rmSync(data, { recursive: true, force: true });
});

const invitation = () => execFileSync('node', ['dist/sealed-tools/invite.js', '--data', data], { cwd: desktop, encoding: 'utf8' }).trim();

/** A browser of its own, as another machine would be. */
async function machine(browser: Browser, name: string) {
    const page = await (await browser.newContext()).newPage();
    page.setDefaultTimeout(30_000);
    page.on('console', (message) => console.log(`[${name}] ${message.type()}: ${message.text()}`));
    page.on('pageerror', (error) => console.log(`[${name}] page error: ${error.message}`));
    await page.goto(`${origin}/app.html`);
    return page;
}

const sidebar = (page: Page, name: string) => page.getByRole('link', { name, exact: true }).first().click();
/** A picture for whoever is working on these screens: SEALED_SHOTS names a folder for them. */
const picture = async (page: Page, name: string) => {
    if (process.env['SEALED_SHOTS']) await page.screenshot({ path: path.join(process.env['SEALED_SHOTS'], `${name}.png`), fullPage: true });
};

test('a browser alone pairs the clinic, and any other one answers its bookings and visitors', async ({ browser }) => {
    test.setTimeout(300_000);
    const first = await machine(browser, 'first');
    const { organisation } = await setUpAndEnter(first, invitation(), 'doctor', PASSWORD);
    const second = await machine(browser, 'second');
    await letIn(second, first, { organisation, username: 'doctor', password: PASSWORD }, 'Second computer');

    await first.evaluate(() => { location.hash = '#/getting-started'; });
    await expect(first.getByTestId('start-hfr')).toBeVisible();
    await expect(first.getByTestId('cloud-link')).toHaveCount(0);
    await first.locator('#hfr-id').fill(HFR);
    await first.getByTestId('start-hfr').getByRole('button', { name: 'Save', exact: true }).click();
    const link = first.getByTestId('cloud-link');
    // Not asked for a second time.
    await expect(link.getByTestId('cloud-saved-hfr')).toContainText(HFR);
    await picture(first, 'getting-started-connect');
    await link.getByTestId('cloud-link-terms').check();
    await press(first, 'Request pairing');
    await first.locator('#cloud-code').fill(FAKE_CODE);
    await picture(first, 'getting-started-code');
    await press(first, 'Pair');
    await expect(link).toContainText('Paired as');
    await picture(first, 'getting-started-paired');
    await link.getByRole('checkbox', { name: 'Online booking' }).click();
    await first.getByPlaceholder('Clinic name (public)').fill('Made-up Clinic');
    await first.getByPlaceholder('City').fill('Madurai');
    await press(first, 'List clinic');
    await expect(link.getByRole('checkbox', { name: 'Online booking' })).toBeChecked();
    await first.evaluate(() => { location.hash = '#/settings'; });
    await press(first, 'General');
    await expect(first.getByTestId('cloud-link')).toContainText('Paired as');
    await expect(first.getByTestId('clinic-computer')).toHaveCount(0);
    await picture(first, 'settings-general');
    await press(first, 'ABDM');
    await expect(first.getByText('Paired with NalamDesk Cloud as facility')).toBeVisible();
    await picture(first, 'settings-abdm');

    // The browser that paired is closed. The other holds the same keys, in the records.
    await first.context().close();
    const two = (n: number) => String(n).padStart(2, '0');
    const next = new Date(Date.now() + 86_400_000);
    const date = `${next.getFullYear()}-${two(next.getMonth() + 1)}-${two(next.getDate())}`;
    await sidebar(second, 'Online Booking');
    await expect(second.getByTestId('booking-setup-banner')).toBeHidden();
    await second.locator('input[type="date"]').first().fill(date);
    await press(second, '10:00');
    await press(second, 'Update Availability');
    await expect(second.getByText(`Slots for ${date} are now published.`)).toBeVisible();

    cloud.book({ ref: '7K3P9QXA2B4M', name: PATIENT, phone: '9333300000', date, time: '10:00', reason: 'Fever' });
    await second.getByTitle('Refresh').click();
    await expect(second.getByRole('heading', { name: PATIENT })).toBeVisible();
    await press(second, 'Accept');
    await second.getByRole('dialog').getByRole('button', { name: 'Accept', exact: true }).click();
    await expect(second.getByText(`Appointment created for ${PATIENT}.`)).toBeVisible();
    expect(cloud.decisions.get('7K3P9QXA2B4M')).toBe('ACCEPTED');

    // A patient scans the counter's code. No one asks for the mail: the page looks by itself.
    cloud.share({ abhaNumber: '91-0000-0000-0001', abhaAddress: 'counter@sbx', name: VISITOR, gender: 'F', dayOfBirth: '1', monthOfBirth: '2',
        yearOfBirth: '1990', phoneNumber: '9333300001' }, 'share-1');
    await sidebar(second, 'Queue');
    await expect(second.getByRole('button', { name: VISITOR })).toBeVisible({ timeout: 60_000 });
    await expect.poll(() => cloud.shareAnswers.length).toBe(1);
    await expect.poll(() => cloud.waiting()).toEqual([]);
    await picture(second, 'queue-scan');
});
