import { Browser, expect, Page, test } from '@playwright/test';
import { ChildProcess, execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { FideliusService } from '../src/main/services/FideliusService';
import { FAKE_CODE, fakeCloud } from '../src/sealed/testing/fake-cloud';
import { letIn, press, setUpAndEnter, signInToScreens } from './helpers';

const desktop = path.join(__dirname, '..');
const PORT = 3918;
/** The pages were built to call it here (playwright.sealed.config.ts). */
const CLOUD_PORT = 3917;
const origin = `http://localhost:${PORT}`;
const PASSWORD = 'a long made-up password';
const HFR = 'IN3310000001';
const PATIENT = 'Booked Testpatient';
const VISITOR = 'Counter Testpatient';
const LATE = 'Midnight Testpatient';
const REFERRED = 'Referred Testpatient';
/** Words only the other hospital's record holds. */
const THEIR_WORDS = 'Made-up Discharge Summary';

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

/** A push service, which a browser under test has none of. */
function madeUpPushes() {
    const made = () => {
        const endpoint = localStorage.getItem('made-up-push');
        return endpoint && { endpoint, options: { applicationServerKey: null },
            unsubscribe: async () => { localStorage.removeItem('made-up-push'); return true; } };
    };
    Object.assign(PushManager.prototype, {
        getSubscription: async () => made(),
        subscribe: async () => {
            localStorage.setItem('made-up-push', 'https://fcm.googleapis.com/fcm/send/made-up');
            return made();
        }
    });
}

/** Wakes the browser's service worker, as its push service would. */
async function wake(page: Page) {
    const browser = await page.context().newCDPSession(page);
    const registered = new Promise<string>((resolve) => {
        browser.on('ServiceWorker.workerRegistrationUpdated', ({ registrations }) => {
            const found = registrations.find((one) => one.scopeURL === `${origin}/` && !one.isDeleted);
            if (found) resolve(found.registrationId);
        });
    });
    await browser.send('ServiceWorker.enable');
    await browser.send('ServiceWorker.deliverPushMessage', { origin, registrationId: await registered, data: '' });
}

test('a browser alone pairs the clinic, and any other one answers its bookings, visitors and other hospitals', async ({ browser }) => {
    test.setTimeout(480_000);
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

    // Another hospital's records, asked for with the patient's consent.
    await sidebar(second, 'Patients');
    await press(second, '+ Add Patient');
    const form = second.getByRole('dialog', { name: 'Patient registration' });
    await form.locator('#pf-name').fill(REFERRED);
    await form.locator('#pf-mobile').fill('9333300002');
    await form.locator('#pf-age').fill('40');
    await form.locator('#pf-gender').selectOption('Female');
    await press(second, 'Save only');
    await second.locator('.ag-row', { hasText: REFERRED }).first().getByText(REFERRED, { exact: true }).click();
    await second.getByRole('button', { name: /^External/ }).click();
    await press(second, 'Request records');
    await second.getByPlaceholder('name@abdm').fill('referred@sbx');
    await press(second, 'Send request');
    const sent = (address: string) => cloud.gatewayCalls.filter((call) => call.path === address);
    const once = async (address: string) => {
        await expect.poll(() => sent(address).length, { timeout: 60_000 }).toBe(1);
        return sent(address)[0];
    };
    const taken = () => expect.poll(() => cloud.waiting(), { timeout: 60_000 }).toEqual([]);
    const HIU = '/api/v3/hiu';
    cloud.callback(`${HIU}/consent/request/on-init`, { consentRequest: { id: 'consent-request-1' },
        response: { requestId: (await once('/consent/v3/request/init')).headers['request-id'] } }, 'cb-init');
    await taken();
    const say = (status: string) => cloud.callback(`${HIU}/consent/request/notify`,
        { notification: { consentRequestId: 'consent-request-1', status, consentArtefacts: [{ id: 'artefact-1' }] } }, `cb-${status}`);
    say('GRANTED');
    cloud.callback(`${HIU}/consent/on-fetch`, {
        response: { requestId: (await once('/consent/v3/fetch')).headers['request-id'] },
        consent: { status: 'GRANTED', consentDetail: { consentId: 'artefact-1', hip: { id: 'IN9910000009' }, permission: { dataEraseAt: '2099-01-01T00:00:00Z' } } }
    }, 'cb-details');
    await taken();
    await second.getByRole('button', { name: /^Visits/ }).first().click();
    await second.getByRole('button', { name: /^External/ }).click();
    await press(second, 'Fetch');
    await expect(second.getByText('Asked 1 facility for records.')).toBeVisible();
    const asked = await once('/data-flow/v3/health-information/request');
    cloud.callback(`${HIU}/health-information/on-request`, { response: { requestId: asked.headers['request-id'] },
        hiRequest: { transactionId: 'txn-1', sessionStatus: 'ACKNOWLEDGED' } }, 'cb-asked');
    const sealed = new FideliusService().encryptBundle({
        resourceType: 'Bundle', type: 'document', timestamp: '2026-09-01T00:00:00Z',
        entry: [
            { resource: { resourceType: 'Composition', title: THEIR_WORDS, date: '2026-09-01T00:00:00Z' } },
            { resource: { resourceType: 'Condition', code: { text: 'Made-up asthma' }, clinicalStatus: 'active' } }
        ]
    }, asked.body.hiRequest.keyMaterial);
    cloud.push({ pageNumber: 1, pageCount: 1, transactionId: 'txn-1', keyMaterial: sealed.keyMaterial,
        entries: [{ content: sealed.encryptedData, careContextReference: 'THEIRS-1' }] });
    // The page looks for it by itself.
    await expect(second.getByText(THEIR_WORDS)).toBeVisible({ timeout: 90_000 });
    await picture(second, 'outside-record');
    // Our service holds it, and cannot read it.
    const [clinic] = fs.readdirSync(data).filter((name) => name.startsWith('clinic-'));
    const kept = () => fs.readdirSync(path.join(data, clinic, 'files'));
    expect(kept()).toHaveLength(2);
    for (const name of kept()) expect(fs.readFileSync(path.join(data, clinic, 'files', name)).includes(THEIR_WORDS)).toBe(false);

    // The patient takes the consent back.
    say('REVOKED');
    await expect.poll(kept, { timeout: 60_000 }).toEqual(['index']);
    await second.getByRole('button', { name: /^Visits/ }).first().click();
    await second.getByRole('button', { name: /^External/ }).click();
    await expect(second.getByText('expired', { exact: true })).toBeVisible();
    await expect(second.getByText(THEIR_WORDS)).toHaveCount(0);
});

/** Pairs from the page a new organisation starts on. */
async function pair(page: Page) {
    await page.evaluate(() => { location.hash = '#/getting-started'; });
    await page.locator('#hfr-id').fill(HFR);
    await page.getByTestId('start-hfr').getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByTestId('cloud-link-terms').check();
    await press(page, 'Request pairing');
    await page.locator('#cloud-code').fill(FAKE_CODE);
    await press(page, 'Pair');
    await expect(page.getByTestId('cloud-link')).toContainText('Paired as');
}

test('a browser that was asked to answers a patient while every page is closed', async ({ browser, browserName }) => {
    test.skip(browserName !== 'chromium', 'only Chromium lets a test wake a browser');
    test.setTimeout(240_000);
    const page = await machine(browser, 'phone');
    const context = page.context();
    await context.grantPermissions(['notifications'], { origin });
    await context.addInitScript(madeUpPushes);
    context.on('serviceworker', (worker) => worker.on('console', (message) => console.log(`[woken] ${message.text()}`)));
    await setUpAndEnter(page, invitation(), 'doctor', PASSWORD);
    await pair(page);
    await page.evaluate(() => { location.hash = '#/settings'; });
    await press(page, 'Devices');
    const waking = page.getByTestId('waking');
    await waking.getByRole('button', { name: 'Turn on' }).click();
    await expect(waking.getByRole('button', { name: 'Turn off' })).toBeVisible();
    expect([...cloud.phones]).toEqual(['https://fcm.googleapis.com/fcm/send/made-up']);
    await picture(page, 'settings-waking');

    const before = cloud.shareAnswers.length;
    // Every page is closed, and a patient scans the code.
    await page.goto('about:blank');
    cloud.share({ abhaNumber: '91-0000-0000-0002', abhaAddress: 'late@sbx', name: LATE, gender: 'M', dayOfBirth: '1', monthOfBirth: '2',
        yearOfBirth: '1980', phoneNumber: '9333300003' }, 'share-2');
    await wake(page);
    await expect.poll(() => cloud.shareAnswers.length, { timeout: 30_000 }).toBe(before + 1);
    await expect.poll(() => cloud.waiting()).toEqual([]);

    // What it saved is there when a page opens, and a page that is open is left to answer.
    await page.goto(`${origin}/app.html`);
    await signInToScreens(page, 'doctor', PASSWORD);
    await sidebar(page, 'Queue');
    await expect(page.getByRole('button', { name: LATE })).toBeVisible({ timeout: 60_000 });
    await page.evaluate(() => { location.hash = '#/settings'; });
    await press(page, 'Devices');
    await waking.getByRole('button', { name: 'Turn off' }).click();
    await expect(waking.getByRole('button', { name: 'Turn on' })).toBeVisible();
    expect(cloud.phones.size).toBe(0);
});
