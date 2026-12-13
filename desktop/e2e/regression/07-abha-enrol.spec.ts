/**
 * 07 — ABHA enrolment and first-run regressions found in the first live
 * ABDM sandbox run (2026-12-12):
 *   - #264 a new install was stuck on the mock gateway even once paired;
 *   - #262 the consent ticks were hidden inside the scrolling terms box, so a
 *     grey Send Code looked broken;
 *   - Send Code without a mobile spent a real OTP, then ABDM refused to create
 *     the ABHA ("mobile: Invalid Mobile Number");
 *   - #260 setup never said the login is "admin".
 *
 * Runs against the unpaired (mock) gateway: no Aadhaar number, OTP or mobile
 * here is real, and nothing leaves the machine.
 */
import { test, expect } from '@playwright/test';
import { ADMIN_PASSWORD, gotoHash, gridRow, launchApp, loginViaUI, registerPatientViaModal, type RegressionApp } from './helpers';

test.describe.serial('First-run setup shows the admin username (#260)', () => {
    let ctx: RegressionApp;

    test.beforeAll(async () => {
        ctx = await launchApp();
    });

    test.afterAll(async () => {
        await ctx?.close();
    });

    test('the password step names the fixed username, read-only', async () => {
        const w = ctx.window;
        await w.evaluate(() => { location.hash = '#/setup'; });
        await w.locator('button:has-text("Get Started")').click();
        const username = w.locator('[data-testid="setup-admin-username"]');
        await expect(username).toBeVisible({ timeout: 15000 });
        await expect(username).toHaveValue('admin');
        await expect(username).toHaveAttribute('readonly', '');
    });
});

test.describe.serial('ABHA enrolment dialog and gateway choice', () => {
    let ctx: RegressionApp;
    const patientName = `ABHA E2E ${Date.now()}`;

    test.beforeAll(async () => {
        ctx = await launchApp();
        await loginViaUI(ctx.window, 'admin', ADMIN_PASSWORD);
    });

    test.afterAll(async () => {
        await ctx?.close();
    });

    test('a new install is not forced onto the mock gateway (#264)', async () => {
        const config = await ctx.window.evaluate(async () => (window as any).electron.db.abdmGetConfig());
        // Unpaired, so the mode is the mock; but no admin forced it, so pairing alone switches to the relay.
        expect(config.forced_mock).toBe(false);
        expect(config.paired).toBe(false);
    });

    const dialog = () => ctx.window.locator('[role="dialog"][aria-label="Link health ID"]');
    const sendCode = () => dialog().locator('button:has-text("Send Code")');

    test('consent ticks are visible without scrolling, and Send Code explains what is missing (#262)', async () => {
        const w = ctx.window;
        await gotoHash(w, '#/patients');
        await registerPatientViaModal(w, { name: patientName, mobile: '9888888801', age: '30', gender: 'Female' });
        await gridRow(w, patientName).click();
        await w.locator('button:has-text("Link Health ID")').first().click();
        await w.locator('button:has-text("New ID instead")').click();

        const boxes = dialog().locator('[data-testid="abha-consent"] input[type="checkbox"]');
        await expect(boxes.first()).toBeVisible();
        // No tick hides inside the scrolling terms text.
        await expect(dialog().locator('[data-testid="abha-terms"] input[type="checkbox"]')).toHaveCount(0);
        const count = await boxes.count();
        expect(count).toBe(8); // I agree, 5 declarations, worker, beneficiary
        for (let i = 0; i < count; i++) await expect(boxes.nth(i)).toBeInViewport();

        await expect(sendCode()).toBeDisabled();
        await expect(dialog().locator('[data-testid="abha-missing"]')).toContainText('Tick "I agree"');
    });

    test('Send Code stays off until a mobile is entered, and stays reachable in a short window', async () => {
        const boxes = dialog().locator('[data-testid="abha-consent"] input[type="checkbox"]');
        const count = await boxes.count();
        for (let i = 0; i < count; i++) {
            if (await boxes.nth(i).isEnabled()) await boxes.nth(i).check();
        }
        await dialog().locator('input[placeholder="12-digit Aadhaar number"]').fill('2341 2341 2341');
        await expect(sendCode()).toBeDisabled();
        await expect(dialog().locator('[data-testid="abha-missing"]')).toContainText('mobile');

        await dialog().locator('[data-testid="abha-mobile"]').fill('12345');
        await expect(sendCode()).toBeDisabled();
        await dialog().locator('[data-testid="abha-mobile"]').fill('9888888801');
        await expect(sendCode()).toBeEnabled();
        await expect(dialog().locator('[data-testid="abha-missing"]')).toHaveCount(0);

        // A laptop-height window: the dialog scrolls, so Send Code can still be reached.
        await ctx.window.setViewportSize({ width: 1280, height: 640 });
        await sendCode().scrollIntoViewIfNeeded();
        await expect(sendCode()).toBeInViewport();
    });

    test('the mock enrolment completes end to end with the mobile carried through', async () => {
        await sendCode().click();
        await expect(dialog().locator('text=Mock gateway')).toBeVisible({ timeout: 15000 });
        await dialog().locator('input[placeholder="Enter the code sent to the patient"]').fill('482916');
        await dialog().locator('button:has-text("Verify & Create ID")').click();
        await expect(dialog().locator('text=@sbx').first()).toBeVisible({ timeout: 15000 });
    });
});
