import { expect, Page, test } from '@playwright/test';
import { ChildProcess, execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { setUpAndEnter } from './helpers';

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

test('opens the clinic on a sealed device and registers a patient', async ({ page }) => {
    const violations: string[] = [];
    page.on('console', (message) => {
        console.log(`[clinic] ${message.type()}: ${message.text()}`);
        if (/content.?security.?policy/i.test(message.text())) violations.push(message.text());
    });
    page.on('pageerror', (error) => console.log(`[clinic] page error: ${error.message}`));

    await page.goto(`${origin}/app.html`);
    // From the set-up page straight into NalamDesk, without typing the password again.
    await setUpAndEnter(page, invitation(), 'doctor', PASSWORD);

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
