import { Browser, expect, Page, test } from '@playwright/test';
import { ChildProcess, execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { arrived, inside, letIn, openSettings, press, recover, setUp, setUpAndEnter, setUpByLink, signInToScreens, status } from './helpers';

const desktop = path.join(__dirname, '..');
const PORT = 3912;
const origin = `http://localhost:${PORT}`;

let data: string;
let journal: ChildProcess;

test.beforeAll(async () => {
    data = fs.mkdtempSync(path.join(os.tmpdir(), 'sealed-screens-'));
    journal = spawn('node', ['dist/sealed-tools/journal.js'], {
        cwd: desktop, stdio: 'inherit',
        env: { ...process.env, NALAMDESK_SEALED_RECORDS: '1', NALAMDESK_SEALED_DATA: data, NALAMDESK_SEALED_PORT: String(PORT), NALAMDESK_SEALED_WEB: 'dist/sealed-web' }
    });
    await expect.poll(() => fetch(origin).then((r) => r.status, () => 0)).toBe(200);
});

test.afterAll(() => {
    journal?.kill();
    fs.rmSync(data, { recursive: true, force: true });
});

/** A browser of its own, as another machine would be. */
async function machine(browser: Browser, name: string) {
    const page = await (await browser.newContext()).newPage();
    page.setDefaultTimeout(30_000);
    page.on('console', (message) => console.log(`[${name}] ${message.type()}: ${message.text()}`));
    page.on('pageerror', (error) => console.log(`[${name}] page error: ${error.message}`));
    await page.goto(`${origin}/app.html`);
    return page;
}

const invitation = () => execFileSync('node', ['dist/sealed-tools/invite.js', '--data', data], { cwd: desktop, encoding: 'utf8' }).trim();

const ADMIN = 'a long made-up password';

/** Asks the records, as the signed-in screens would, to add a member of staff. */
const addStaff = (page: Page, user: Record<string, string>) => page.evaluate(async (user) => {
    const { token } = JSON.parse(sessionStorage.getItem('nalamdesk_session')!);
    const response = await (window as any).nalamdeskSealed.transport.request({
        method: 'POST', path: '/api/ipc/saveUser', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify([user])
    });
    return response.status;
}, user);

test('sets up an organisation, lets a second device in, comes back with a code on a third, and removes one', async ({ browser }) => {
    test.setTimeout(240_000);
    const first = await machine(browser, 'first');
    const { codes, organisation } = await setUp(first, invitation(), 'doctor', ADMIN);
    for (const code of codes) expect(code).toMatch(/^(\w{4}-){6}\w{4}$/);
    const [sheet] = await Promise.all([first.waitForEvent('download'), press(first, 'Download PDF')]);
    expect(fs.readFileSync(await sheet.path(), 'latin1')).toContain(codes[4]);

    // The codes stay on the page until they are said to be saved.
    await first.reload();
    await expect(first.locator('#recovery-codes li')).toHaveText(codes);
    await press(first, 'I have saved them');
    // After a reload the page no longer has the password, so the screens ask.
    await expect(first.getByTestId('login-organisation')).toContainText(organisation);
    await signInToScreens(first, 'doctor', ADMIN);
    await expect(first.getByTestId('organisation-id').first()).toHaveText(organisation);
    expect(await addStaff(first, { name: 'Front Desk', username: 'desk', password: 'temporary-1', role: 'receptionist' })).toBe(200);

    const second = await machine(browser, 'second');
    await letIn(second, first, { organisation, username: 'desk', password: 'temporary-1' }, 'Front phone');
    // Its own screens say the same, and a member arriving at the sign-in page is sent on.
    await second.goto(`${origin}/app.html`);
    await second.waitForURL(/\/screens\//);

    const third = await machine(browser, 'third');
    await recover(third, codes[0].toLowerCase());
    await signInToScreens(third, 'doctor', ADMIN);
    await openSettings(third, 'Devices');
    await expect(third.getByTestId('codes-left')).toContainText('4 codes work');

    // A forgotten administrator password is replaced with another code: each works once.
    await third.goto(`${origin}/app.html?reset`);
    await third.locator('#reset-code').fill(codes[1]);
    await third.locator('#reset-admin').fill('doctor');
    await third.locator('#reset-admin-password').fill('another long made-up one');
    await press(third, 'Set the new password');
    await expect(status(third)).toHaveText('The new password is set. Sign in with it.');
    await third.getByRole('link', { name: 'Back to sign in', exact: true }).click();
    await signInToScreens(third, 'doctor', 'another long made-up one');
    await openSettings(third, 'Devices');
    await expect(third.getByTestId('codes-left')).toContainText('3 codes work');

    // New codes end the old ones.
    await press(third, 'Make new codes');
    await third.getByLabel('Your password').fill('another long made-up one');
    await third.getByRole('dialog').getByRole('button', { name: 'Make new codes', exact: true }).click();
    const made = third.getByTestId('new-codes').locator('li');
    await expect(made).toHaveCount(5, { timeout: 60_000 });
    for (const code of await made.allTextContents()) expect(codes).not.toContain(code);
    await press(third, 'I have saved them');
    await expect(third.getByTestId('codes-left')).toContainText('5 codes work');

    // The organisation keeps its own copy, and can start again from it.
    await press(third, 'Export the records');
    await third.getByLabel('Password for the file').fill('a long export password');
    const [exported] = await Promise.all([
        third.waitForEvent('download'), third.getByRole('dialog').getByRole('button', { name: 'Export', exact: true }).click()
    ]);
    expect(exported.suggestedFilename()).toMatch(/\.ndexport$/);
    const [log] = await Promise.all([third.waitForEvent('download'), press(third, 'Download the access log')]);
    expect(fs.readFileSync(await log.path(), 'utf8')).toContain('"RECORDS_EXPORTED"');

    const fourth = await machine(browser, 'fourth');
    await arrived(fourth);
    await press(fourth, 'Set up a new organisation');
    await fourth.locator('#entered-code').fill(invitation());
    await fourth.locator('#accept-code').check();
    await press(fourth, 'Continue');
    await press(fourth, 'Start from an export file instead');
    await fourth.locator('#restore-file').setInputFiles(await exported.path());
    await fourth.locator('#restore-password').fill('a long export password');
    await press(fourth, 'Start from the file');
    await expect(fourth.locator('#recovery-codes li')).toHaveCount(5);
    await expect(fourth.locator('#your-organisation')).not.toHaveText(organisation);
    await press(fourth, 'I have saved them');
    await signInToScreens(fourth, 'doctor', 'another long made-up one');

    // A computer that is off cannot say it has followed a removal, so it is marked.
    await first.context().close();
    const phone = third.getByTestId('sealed-device').filter({ hasText: 'Front phone' });
    await phone.getByRole('button', { name: 'Remove Front phone', exact: true }).click();
    await third.getByRole('dialog').getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(phone).toHaveCount(0);
    await expect(third.getByTestId('device-behind')).toHaveCount(1);
    await second.goto(`${origin}/app.html`);
    await expect(second.getByRole('heading', { name: 'This device was removed' })).toBeVisible();
    await press(second, 'Clear this device');
    await arrived(second);
});

test('shows how far the first copy has got, and goes on when the internet comes back', async ({ browser, browserName }) => {
    test.skip(browserName !== 'chromium', 'only Chromium lets a test hold back what a worker asks for');
    const first = await machine(browser, 'first');
    const { codes } = await setUpAndEnter(first, invitation(), 'doctor', ADMIN);
    // Ending the code that was used makes a copy in parts.
    const second = await machine(browser, 'second');
    await recover(second, codes[0]);
    await second.waitForURL(/\/screens\//);
    await expect.poll(() => fs.readdirSync(data, { recursive: true }).filter((name) => String(name).endsWith('.list')).length).toBeGreaterThan(0);

    const third = await machine(browser, 'third');
    await third.context().route('**/parts/*', (route) => route.abort());
    await recover(third, codes[1]);
    await expect(third.getByRole('heading', { name: 'Setting up this device', exact: true })).toBeVisible();
    await expect(third.getByRole('progressbar', { name: 'Copied so far' })).toBeVisible();
    await expect(third.locator('#progress-note')).toHaveText('Waiting for the internet. It goes on by itself.');
    if (process.env['SEALED_SHOTS']) await third.screenshot({ path: path.join(process.env['SEALED_SHOTS'], 'first-copy.png') });
    await third.context().unroute('**/parts/*');
    await signInToScreens(third, 'doctor', ADMIN);
});

test('says why the screens cannot open in a second tab, and recovers when the first closes', async ({ browser }) => {
    const first = await machine(browser, 'first-tab');
    await setUpAndEnter(first, invitation(), 'doctor', ADMIN);

    const second = await first.context().newPage();
    await second.goto(`${origin}/screens/#/login`);
    const banner = second.getByTestId('connection-banner');
    await expect(banner).toContainText('NalamDesk is already open in another tab on this device');

    await first.close();
    // The retries back off to half a minute apart.
    await expect(banner).toBeHidden({ timeout: 45_000 });
    await second.locator('#username').fill('doctor');
    await second.locator('#password').fill(ADMIN);
    await press(second, 'Login');
    await inside(second);
});

test('sets up from the link in the email, and starts from a page that stays in the menu', async ({ browser, browserName }) => {
    test.setTimeout(180_000);
    const page = await machine(browser, 'link');
    await setUpByLink(page, origin, invitation(), 'root', ADMIN);
    // Only Chromium can be told to let the test read what was copied.
    if (browserName === 'chromium') await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
    await press(page, 'Copy ID and codes');
    await expect(page.locator('#copy-codes')).toHaveText('Copied');
    if (browserName === 'chromium') {
        const copied = await page.evaluate(() => navigator.clipboard.readText());
        expect(copied).toContain(`Organisation ID: ${await page.locator('#your-organisation').textContent()}`);
        expect(copied).toContain((await page.locator('#recovery-codes li').allTextContents())[4]);
    }

    await press(page, 'I have saved them');
    await inside(page);
    await expect(page.getByRole('heading', { name: 'Getting started', exact: true })).toBeVisible();
    await page.locator('#hfr-id').fill('IN123');
    await press(page, 'Save');
    await expect(page.getByRole('alert')).toHaveText('Enter IN followed by 10 digits.');
    await page.locator('#hfr-id').fill('IN2710000123');
    await press(page, 'Save');
    await expect(page.getByTestId('hfr-saved')).toHaveText('IN2710000123');

    // One save of about 180 KB. WebKit on Linux crashes signing more than 64 KB (src/sealed/README.md).
    if (browserName !== 'webkit') {
        await press(page, 'Load demo data');
        await page.getByRole('dialog').getByRole('button', { name: 'Load demo data', exact: true }).click();
        await press(page, 'Remove demo data');
        await page.getByRole('dialog').getByRole('button', { name: 'Remove', exact: true }).click();
    }
    await expect(page.getByRole('button', { name: 'Load demo data', exact: true })).toBeVisible();

    await openSettings(page, 'Users');
    await expect(page.getByText('ROOT USER', { exact: true })).toBeVisible();
    await page.locator('a[href="#/getting-started"]').first().evaluate((link: HTMLElement) => link.click());
    await expect(page.getByTestId('hfr-saved')).toBeVisible();
    await page.context().close();
});

test('a page left open over an update starts again on the screen that was asked for', async ({ browser }) => {
    test.setTimeout(120_000);
    // Without its own copy of the pages, as after the new ones have taken its place.
    const page = await (await browser.newContext({ serviceWorkers: 'block' })).newPage();
    page.setDefaultTimeout(30_000);
    await page.goto(`${origin}/app.html`);
    await setUpAndEnter(page, invitation(), 'doctor', ADMIN);
    await expect(page.locator('#hfr-id')).toBeVisible();

    let looked = false;
    page.on('request', (request) => { looked ||= request.method() === 'HEAD'; });
    await page.route(/\/screens\/chunk-/, (route) => (looked ? route.continue() : route.fulfill({ status: 404 })));
    await page.getByRole('link', { name: 'Patients', exact: true }).first().click();
    await expect(page.locator('app-patient-list')).toBeVisible();
    expect(looked).toBe(true);
    await expect(page.getByText('Root user', { exact: true }).first()).toBeAttached();
    await page.context().close();
});

test('never says there are no patients while the records are still opening', async ({ browser }) => {
    test.setTimeout(120_000);
    const page = await machine(browser, 'opening');
    await setUpAndEnter(page, invitation(), 'doctor', ADMIN);
    // The screens renew their sign-in as they start, so the first token read may already be the old one.
    await expect.poll(() => page.evaluate(async () => {
        const { token } = JSON.parse(sessionStorage.getItem('nalamdesk_session')!);
        const response = await (window as any).nalamdeskSealed.transport.request({
            method: 'POST', path: '/api/ipc/savePatient', headers: { authorization: `Bearer ${token}` },
            body: JSON.stringify([{ name: 'Zubeida Testcase', age: 30, gender: 'Female', mobile: '9111100000' }])
        });
        return response.status;
    })).toBe(200);
    // Notes what the count says in every frame, from the first one on.
    await page.addInitScript(() => {
        const seen: string[] = (window as any).countsSeen = [];
        const look = () => {
            const text = document.querySelector('[data-testid="opening-screen"]') ? 'opening'
                : document.querySelector('[data-testid="total-patients"]')?.textContent?.trim();
            if (text !== undefined && seen.at(-1) !== text) seen.push(text);
            requestAnimationFrame(look);
        };
        look();
    });
    await page.goto(`${origin}/screens/index.html#/dashboard`);
    await page.reload();
    await expect(page.getByTestId('total-patients')).toHaveText('1');
    const seen = await page.evaluate(() => (window as any).countsSeen);
    expect(seen).toContain('opening');
    expect(seen).not.toContain('0');
});

test('says that it is loading, on every screen, while the answers are slow', async ({ browser }) => {
    test.setTimeout(120_000);
    const page = await machine(browser, 'slow');
    await setUpAndEnter(page, invitation(), 'doctor', ADMIN);
    // No question to the records is answered before the test has looked.
    await page.addInitScript(() => {
        let bridge: any;
        Object.defineProperty(window, 'nalamdeskSealed', {
            configurable: true,
            get: () => bridge,
            set: (made) => {
                const request = (ask: any) => ask.path.startsWith('/api/ipc/') ? new Promise(() => undefined) : made.transport.request(ask);
                bridge = { ...made, transport: { ...made.transport, request } };
            }
        });
    });
    for (const [width, height] of [[1280, 800], [390, 844]]) {
        await page.setViewportSize({ width, height });
        for (const screen of ['dashboard', 'queue', 'patients', 'visits', 'follow-ups', 'queue-history', 'pharmacy', 'payments', 'appointments']) {
            await page.goto(`${origin}/screens/index.html#/${screen}`);
            await page.reload();
            await inside(page);
            await expect(page.locator('[data-testid="loading"], .loading-spinner').or(page.getByText(/^\s*Loading(…|\.\.\.)\s*$/)).locator('visible=true').first(), `${screen} at ${width}`).toBeVisible();
            const said = await page.locator('body').innerText();
            expect(said, `${screen} at ${width}`).not.toMatch(/\b0 (registered|waiting|overdue|issued|medicines|to collect|in queue)|\(0\)|No (one|patients|visits|bookings|follow-ups|more appointments|confirmed|stock|finished)\b|All Caught Up|None waiting/i);
        }
    }
});
