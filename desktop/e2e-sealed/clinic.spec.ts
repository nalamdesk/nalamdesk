import { expect, Page, test } from '@playwright/test';
import { ChildProcess, execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const desktop = path.join(__dirname, '..');
const PORT = 3914;
const origin = `http://localhost:${PORT}`;
const PASSWORD = 'a long made-up password';

let data: string;
let journal: ChildProcess;

test.beforeAll(async () => {
    data = fs.mkdtempSync(path.join(os.tmpdir(), 'sealed-clinic-'));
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

const invitation = () => execFileSync('node', ['dist/sealed-tools/invite.js', '--data', data], { cwd: desktop, encoding: 'utf8' }).trim();

const patient = {
    name: 'Madeup Testpatient',
    mobile: '9876501234',
    age: '34',
    gender: 'Female'
};

async function signInClinic(page: Page) {
    await page.goto(`${origin}/app.html`);
    await expect(page.locator('#status')).toHaveText('This browser is not part of a clinic.');
    await page.locator('#invite').fill(invitation());
    await page.locator('#clinic-name').fill('Test Clinic');
    await page.locator('#admin-name').fill('Dr. Test');
    await page.locator('#admin-username').fill('doctor');
    await page.locator('#admin-password').fill(PASSWORD);
    await page.locator('#accept-terms').check();
    await page.getByRole('button', { name: 'Start', exact: true }).click();
    await expect(page.locator('#status')).toHaveText('Open. Sign in.');
}

test('opens the clinic on a sealed device and registers a patient', async ({ page }) => {
    const violations: string[] = [];
    page.on('console', (message) => {
        console.log(`[clinic] ${message.type()}: ${message.text()}`);
        if (/content.?security.?policy/i.test(message.text())) violations.push(message.text());
    });
    page.on('pageerror', (error) => console.log(`[clinic] page error: ${error.message}`));

    await signInClinic(page);
    await expect(page.locator('#recovery-codes li')).toHaveCount(5);
    await expect(page.locator('#recovery-codes li').first()).toHaveText(/^(\w{4}-){6}\w{4}$/);

    await page.getByRole('link', { name: 'Open the clinic', exact: true }).click();
    // This page has sign-in fields of the same names, so wait to be on the screens.
    await page.waitForURL(/\/screens\//);
    await expect(page.locator('#username')).toBeVisible();
    await page.locator('#username').fill('doctor');
    await page.locator('#password').fill(PASSWORD);
    await page.getByRole('button', { name: 'Login', exact: true }).click();

    await page.getByRole('link', { name: 'Patients', exact: true }).first().click();
    await expect(page.getByRole('heading', { name: 'Patients', exact: true })).toBeVisible();
    await page.getByRole('button', { name: '+ Add Patient', exact: true }).click();

    const dialog = page.getByRole('dialog', { name: 'Patient registration' });
    await expect(dialog).toBeVisible();
    await dialog.locator('#pf-name').fill(patient.name);
    await dialog.locator('#pf-mobile').fill(patient.mobile);
    await dialog.locator('#pf-age').fill(patient.age);
    await dialog.locator('#pf-gender').selectOption(patient.gender);
    await dialog.getByRole('button', { name: 'Save only', exact: true }).click();
    await expect(dialog).toBeHidden();

    await expect(page.locator(`.ag-row:has-text("${patient.name}")`)).toBeVisible();

    // A reload starts a new worker, and the same person stays signed in.
    await page.reload();
    await expect(page.locator(`.ag-row:has-text("${patient.name}")`)).toBeVisible();
    await expect(page.locator('#username')).toHaveCount(0);
    expect(violations).toEqual([]);
});
