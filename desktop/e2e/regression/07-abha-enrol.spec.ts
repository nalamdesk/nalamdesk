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
        // Unpaired, so the desk is told before typing anything that none of this is real.
        await expect(dialog().locator('[data-testid="abha-demo"]')).toContainText('this is not real');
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
        // The made-up ID cannot be put on the chart or printed.
        await expect(dialog().getByText('Demo card, not a real ABHA')).toBeVisible();
        for (const name of ['Link to Patient', 'Print Card', 'Save PDF']) {
            await expect(dialog().getByRole('button', { name })).toHaveCount(0);
        }
        const dir = process.env['ABHA_SHOTS'];
        if (dir) await ctx.window.screenshot({ path: `${dir}/demo-card.png` });
    });
});

/**
 * The steps a live ABDM enrolment adds (the mock gateway has no transaction, so
 * ABDM's answers are stood in for at the IPC boundary): mobile verification,
 * address choice, email, and finding an ABHA by mobile.
 */
test.describe.serial('ABHA steps after creation, and search by mobile', () => {
    let ctx: RegressionApp;
    const patientName = `ABHA Steps ${Date.now()}`;
    const dialog = () => ctx.window.locator('[role="dialog"][aria-label="Link health ID"]');
    const shot = async (name: string) => {
        const dir = process.env['ABHA_SHOTS'];
        if (dir) await ctx.window.screenshot({ path: `${dir}/${name}.png` });
    };

    test.beforeAll(async () => {
        ctx = await launchApp();
        await loginViaUI(ctx.window, 'admin', ADMIN_PASSWORD);
        await ctx.app.evaluate(({ ipcMain }: any) => {
            const answer = (name: string, fn: (input: any) => any) => {
                ipcMain.removeHandler(`db:${name}`);
                ipcMain.handle(`db:${name}`, (_e: any, input: any) => fn(input));
            };
            answer('abdmAbhaRequestOtp', () => ({ txnId: 'e2e-1' }));
            answer('abdmAbhaConfirmOtp', () => ({ abhaAddress: '91000000000000@sbx', abhaNumber: '91-0000-0000-0000', name: 'Test Person', txnId: 'e2e-1', verifyMobile: true }));
            answer('abdmAbhaContactOtp', () => ({ txnId: 'e2e-2' }));
            answer('abdmAbhaVerifyContact', (input) => {
                if (input.otp !== '482916') throw new Error('Entered OTP is incorrect');
                return { mock: false };
            });
            answer('abdmAbhaSuggest', () => ({ suggestions: ['test.person', 'testperson90', 'test_person1'] }));
            answer('abdmAbhaSetAddress', (input) => {
                if (input.abhaAddress === 'testuser@sbx') throw new Error('ABHA address already exists');
                return { abhaAddress: input.abhaAddress };
            });
            answer('abdmAbhaCard', () => ({ name: 'Test Person', gender: 'F' }));
            answer('abdmAbhaFindByMobile', () => ({
                txnId: 'e2e-3',
                accounts: [
                    { index: 1, name: 'Test Person', abhaNumber: 'xx-xxxx-xxxx-0001', abhaAddress: '' },
                    { index: 2, name: 'Other Person', abhaNumber: 'xx-xxxx-xxxx-0002', abhaAddress: '' }
                ]
            }));
            answer('abdmAbhaFoundOtp', () => ({ txnId: 'e2e-4' }));
        });
        await gotoHash(ctx.window, '#/patients');
        await registerPatientViaModal(ctx.window, { name: patientName, mobile: '9888888802', age: '30', gender: 'Female' });
        await gridRow(ctx.window, patientName).click();
        await ctx.window.locator('button:has-text("Link Health ID")').first().click();
    });

    test.afterAll(async () => {
        await ctx?.close();
    });

    test('a click outside leaves the dialog open', async () => {
        await ctx.window.mouse.click(5, 5);
        await expect(dialog()).toBeVisible();
    });

    test('every ABHA on a mobile is listed and none is picked for the desk', async () => {
        await dialog().locator('[data-testid="abha-find-open"]').click();
        await dialog().locator('[data-testid="abha-find-mobile"]').fill('123');
        await dialog().getByRole('button', { name: 'Search' }).click();
        await expect(dialog().getByText('Please enter a valid mobile number.')).toBeVisible();
        await dialog().locator('[data-testid="abha-find-mobile"]').fill('9888888802');
        await dialog().getByRole('button', { name: 'Search' }).click();
        await expect(dialog().locator('[data-testid="abha-found"] input[type="radio"]')).toHaveCount(2);
        await expect(dialog().getByRole('button', { name: 'Send OTP' })).toHaveCount(0);
        await dialog().locator('[data-testid="abha-found"] input[type="radio"]').nth(1).check();
        await expect(dialog().getByRole('button', { name: 'Send OTP' })).toBeVisible();
        await shot('1-find');
        await dialog().getByRole('button', { name: 'Back' }).click();
    });

    test('an ABHA number offers the Aadhaar or ABHA mobile for its code', async () => {
        const input = dialog().locator('input[placeholder^="name@abdm"]');
        const via = dialog().locator('[data-testid="abha-code-via"]');
        await input.fill('asha@sbx');
        await expect(via).toHaveCount(0);
        await input.fill('91-0000-0000-0000');
        await expect(via.getByLabel('ABHA-linked mobile')).toBeChecked();
        await via.getByLabel('Aadhaar-linked mobile').check();
        await shot('0-via');
        await input.fill('');
    });

    test('mobile verification, address choice and email after creation', async () => {
        await dialog().locator('button:has-text("New ID instead")').click();
        const boxes = dialog().locator('[data-testid="abha-consent"] input[type="checkbox"]');
        await expect(boxes.first()).toBeVisible();
        for (let i = 0; i < await boxes.count(); i++) {
            if (await boxes.nth(i).isEnabled()) await boxes.nth(i).check();
        }
        await dialog().locator('input[placeholder="12-digit Aadhaar number"]').fill('2341 2341 2341');
        await dialog().locator('[data-testid="abha-mobile"]').fill('9888888802');
        await dialog().locator('button:has-text("Send Code")').click();
        await dialog().locator('input[placeholder="Enter the code sent to the patient"]').fill('482916');
        await dialog().locator('button:has-text("Verify & Create ID")').click();

        await dialog().getByRole('button', { name: 'Send Code' }).click();
        await dialog().locator('[data-testid="abha-contact-otp"]').fill('000000');
        await dialog().getByRole('button', { name: 'Verify Mobile' }).click();
        await expect(dialog().getByText('Entered OTP is incorrect')).toBeVisible();
        await shot('2-mobile');
        await dialog().locator('[data-testid="abha-contact-otp"]').fill('482916');
        await dialog().getByRole('button', { name: 'Verify Mobile' }).click();

        const address = dialog().locator('[data-testid="abha-new-address"]');
        const use = dialog().getByRole('button', { name: 'Use this address' });
        await expect(dialog().locator('[data-testid="abha-suggestions"] button')).toHaveCount(3);
        await address.fill('ab');
        await expect(use).toBeDisabled();
        await address.fill('testuser');
        await use.click();
        await expect(dialog().locator('[data-testid="abha-taken"]')).toContainText('ABHA address already exists.');
        await shot('3-address');

        // Closed part way: it asks, and the chart offers the way back to the same step.
        await dialog().locator('button[aria-label="Close"]').click();
        await expect(ctx.window.getByRole('button', { name: 'Close setup' })).toBeVisible();
        await ctx.window.waitForTimeout(500); // the confirmation fades in
        await shot('5-confirm');
        await ctx.window.getByRole('button', { name: 'Close setup' }).click();
        await expect(dialog()).toHaveCount(0);
        await shot('6-chart');
        await ctx.window.getByRole('button', { name: 'Finish setup' }).click();
        await expect(dialog().locator('[data-testid="abha-resumed"]')).toBeVisible();
        await expect(dialog().locator('[data-testid="abha-new-address"]')).toBeVisible();
        await shot('7-resumed');
        await dialog().locator('[data-testid="abha-suggestions"] button').first().click();
        await use.click();

        await expect(dialog().getByText('test.person@sbx')).toBeVisible();
        await expect(dialog().locator('[data-testid="abha-number"]')).toHaveText('91-0000-0000-0000');
        await dialog().getByRole('button', { name: 'Verify an email (optional)' }).click();
        await dialog().locator('input[type="email"]').fill('patient@example.com');
        await dialog().getByRole('button', { name: 'Send Code' }).click();
        await dialog().locator('[aria-label="Email verification code"]').fill('482916');
        await dialog().getByRole('button', { name: 'Verify Email' }).click();
        await expect(dialog().getByText('Email verified: patient@example.com')).toBeVisible();
        await shot('4-card');
    });
});
