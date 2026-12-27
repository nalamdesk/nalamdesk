import { Browser, expect, Page, test } from '@playwright/test';
import { ChildProcess, execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import jsQR from 'jsqr';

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
    page.on('console', (message) => console.log(`[${name}] ${message.type()}: ${message.text()}`));
    page.on('pageerror', (error) => console.log(`[${name}] page error: ${error.message}`));
    await page.goto(`${origin}/app.html`);
    await expect(page.locator('#status')).toHaveText('This browser is not part of a clinic.');
    return page;
}

/** What the camera of another device would read off this canvas. */
async function read(page: Page, canvas: string) {
    const { pixels, width, height } = await page.locator(canvas).evaluate((element: HTMLCanvasElement) => {
        const { data, width, height } = element.getContext('2d')!.getImageData(0, 0, element.width, element.height);
        return { pixels: Array.from(data), width, height };
    });
    return jsQR(new Uint8ClampedArray(pixels), width, height)?.data;
}

const invitation = () => execFileSync('node', ['dist/sealed-tools/invite.js', '--data', data], { cwd: desktop, encoding: 'utf8' }).trim();

const ADMIN = 'a long made-up password';
async function signIn(page: Page, username: string, password: string) {
    await page.getByLabel('Username', { exact: true }).locator('visible=true').fill(username);
    await page.locator('#password').fill(password);
    await press(page, 'Sign in');
}
const status = (page: Page) => page.locator('#status');
const press = (page: Page, name: string) => page.getByRole('button', { name, exact: true }).click();

test('starts a clinic, joins a second device by its codes, recovers on a third, and removes one', async ({ browser }) => {
    const first = await machine(browser, 'first');
    await first.getByLabel('Invitation', { exact: true }).fill(invitation());
    await first.locator('#clinic-name').fill('Test Clinic');
    await first.locator('#admin-name').fill('Dr. Test');
    await first.locator('#admin-username').fill('doctor');
    await first.locator('#admin-password').fill(ADMIN);
    await press(first, 'Start');
    await expect(status(first)).toHaveText('Accept the terms first.');
    await first.locator('#accept-terms').check();
    await press(first, 'Start');
    await expect(status(first)).toHaveText('Open. Sign in.');
    const shown = first.locator('#recovery-codes li');
    await expect(shown).toHaveCount(5);
    const codes = await shown.allTextContents();
    for (const code of codes) expect(code).toMatch(/^(\w{4}-){6}\w{4}$/);

    // The codes stay on the screen until they are said to be saved. The
    // service is slow to answer here, so that the button is pressed while the
    // records are still opening: the press must not be lost.
    await first.context().route('**/v1/clinics/**', async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        await route.continue().catch(() => undefined);
    });
    await first.reload();
    await expect(shown).toHaveText(codes);
    await press(first, 'I have saved them');
    await expect(first.locator('#recovery')).toBeHidden();
    await first.context().unrouteAll({ behavior: 'ignoreErrors' });
    await first.reload();
    await expect(status(first)).toHaveText('Open. Sign in.');
    await expect(first.locator('#recovery')).toBeHidden();
    await expect(first.locator('#member')).toBeHidden();
    await signIn(first, 'doctor', ADMIN);
    await expect(status(first)).toHaveText('Signed in.');
    await first.locator('#staff-name').fill('Front Desk');
    await first.locator('#staff-username').fill('desk');
    await first.locator('#staff-password').fill('temporary-1');
    await press(first, 'Add');
    await expect(first.locator('#staff')).toContainText('Front Desk (desk), receptionist');

    const second = await machine(browser, 'second');
    await second.getByLabel('This device is a').selectOption('phone');
    await second.locator('#accept-terms').check();
    await press(second, 'Ask to join');
    await expect(status(second)).toContainText('Waiting to be approved as phone-');
    const request = (await read(second, '#request-qr'))!;
    expect(request).toBe(await second.locator('#request').inputValue());

    await first.locator('#joining').fill(request);
    await press(first, 'Approve');
    await expect(first.locator('#approved')).toBeVisible();
    const joinCode = (await read(first, '#join-qr'))!;
    expect(joinCode).toBe(await first.locator('#join-code').inputValue());
    await second.locator('#ticket').fill(joinCode);
    await press(second, 'Join');
    await expect(status(second)).toHaveText('Open. Sign in.');
    // The new device signs the receptionist in, who sees no staff or device controls.
    await signIn(second, 'desk', 'temporary-1');
    await expect(status(second)).toContainText('temporary');
    await second.locator('#new-password').fill('my own words');
    await press(second, 'Sign in');
    await expect(status(second)).toHaveText('Signed in.');
    await expect(second.locator('#who')).toHaveText('Front Desk, receptionist');
    await expect(second.locator('#admin')).toBeHidden();
    await press(first, 'Done');
    await expect(first.locator('#join-code')).toHaveValue('');

    await press(first, 'Add a made-up patient');
    await expect(second.locator('#patients')).toHaveText('1');
    await expect(second.locator('#check-code')).toHaveText((await first.locator('#check-code').textContent())!);

    const third = await machine(browser, 'third');
    await third.locator('#accept-terms').check();
    await third.getByLabel('Recovery code', { exact: true }).fill(codes[0].toLowerCase());
    await press(third, 'Open with the code');
    await expect(status(third)).toHaveText('Open. Sign in.');
    await signIn(third, 'doctor', ADMIN);
    await expect(third.locator('#patients')).toHaveText('1');

    // A forgotten administrator password is replaced with another code: each works once.
    await press(third, 'Sign out');
    await third.getByText('The administrator forgot their password').click();
    await third.locator('#reset-code').fill(codes[1]);
    await third.locator('#reset-admin').fill('doctor');
    await third.locator('#reset-admin-password').fill('another long made-up one');
    await press(third, 'Set the new password');
    await expect(status(third)).toHaveText('The new password is set. Sign in with it.');
    await signIn(third, 'doctor', 'another long made-up one');
    await expect(status(third)).toHaveText('Signed in.');

    // And an administrator resets anyone else's.
    await third.locator('#reset-username').fill('desk');
    await third.locator('#reset-password').fill('temporary-2');
    await press(third, 'Reset the password');
    await expect(status(third)).toContainText('desk can sign in with the temporary password');

    // The clinic keeps its own copy, and can start again from it.
    await third.locator('#export-password').fill('a long export password');
    const [exported] = await Promise.all([third.waitForEvent('download'), press(third, 'Export the records')]);
    expect(exported.suggestedFilename()).toMatch(/\.ndexport$/);
    const [log] = await Promise.all([third.waitForEvent('download'), press(third, 'Download the access log')]);
    expect(fs.readFileSync(await log.path(), 'utf8')).toContain('"RECORDS_EXPORTED"');

    const fourth = await machine(browser, 'fourth');
    await fourth.locator('#accept-terms').check();
    await fourth.getByText('Start a clinic from an export file').click();
    await fourth.locator('#restore-invite').fill(invitation());
    await fourth.locator('#restore-file').setInputFiles(await exported.path());
    await fourth.locator('#restore-password').fill('a long export password');
    await press(fourth, 'Start from the file');
    await expect(fourth.locator('#recovery-codes li')).toHaveCount(5);
    for (const code of await fourth.locator('#recovery-codes li').allTextContents()) expect(codes).not.toContain(code);
    await expect(status(fourth)).toHaveText('Open. Sign in.');
    await signIn(fourth, 'doctor', 'another long made-up one');
    await expect(fourth.locator('#patients')).toHaveText('1');

    const phone = (await second.locator('#self').textContent())!;
    await third.getByLabel(`Name for ${phone}`).fill('Old phone');
    await press(third, `Save the name of ${phone}`);
    await expect(status(third)).toHaveText('Name saved.');
    await press(third, 'Remove Old phone');
    await third.getByRole('button', { name: 'Remove Old phone' }).click();
    await expect(status(third)).toHaveText('Old phone is removed.');
    await expect(status(second)).toContainText('removed from the clinic');
    await press(second, 'Clear this device');
    await expect(status(second)).toHaveText('This browser is not part of a clinic.');

    // And the browser is still that device after it is closed and opened again.
    await third.reload();
    await expect(status(third)).toHaveText('Open. Sign in.');
    await signIn(third, 'doctor', 'another long made-up one');
    // Says why, should the sign-in be refused.
    await expect(status(third)).toHaveText('Signed in.');
    await expect(third.locator('#patients')).toHaveText('1');
});

test('says why the screens cannot open in a second tab, and recovers when the first closes', async ({ browser }) => {
    const first = await machine(browser, 'first-tab');
    await first.getByLabel('Invitation', { exact: true }).fill(invitation());
    await first.locator('#clinic-name').fill('Test Clinic');
    await first.locator('#admin-name').fill('Dr. Test');
    await first.locator('#admin-username').fill('doctor');
    await first.locator('#admin-password').fill(ADMIN);
    await first.locator('#accept-terms').check();
    await press(first, 'Start');
    await expect(status(first)).toHaveText('Open. Sign in.');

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
    await expect(second).toHaveURL(/dashboard/);
});
