/**
 * 12 — Dialogs by keyboard: registration, vitals and the allergy alert take the
 * focus, keep it, ask before dropping typed text and give the focus back.
 */
import { test, expect } from '@playwright/test';
import { ADMIN_PASSWORD, launchApp, loginViaUI, provisionRoleUsers, type RegressionApp } from './helpers';

test.describe.serial('Dialogs by keyboard', () => {
    let ctx: RegressionApp;
    const patientName = `Test Dialog ${'abcdefghij'[Date.now() % 10]}${'abcdefghij'[Math.floor(Date.now() / 10) % 10]}`;

    const focused = () => ctx.window.evaluate(() => {
        const el = document.activeElement as HTMLElement;
        return el?.id || el?.getAttribute('aria-label') || el?.textContent?.trim() || el?.tagName;
    });
    const insideDialog = () => ctx.window.evaluate(() => !!document.activeElement?.closest('[aria-modal="true"]'));

    test.beforeAll(async () => {
        ctx = await launchApp();
        await loginViaUI(ctx.window, 'admin', ADMIN_PASSWORD);
        await provisionRoleUsers(ctx.window);
    });

    test.afterAll(async () => {
        await ctx?.close();
    });

    test('registration goes in without the mouse, and typed text is not dropped by Escape', async () => {
        const page = ctx.window;
        await page.getByRole('link', { name: 'Patients' }).first().click();
        const add = page.getByRole('button', { name: '+ Add Patient' });
        const form = page.getByRole('dialog', { name: 'Patient registration' });
        const question = page.getByRole('dialog', { name: 'Discard what you typed?' });

        await add.focus();
        await page.keyboard.press('Enter');
        await expect(form).toBeVisible();
        await expect.poll(focused).toBe('pf-name');

        for (let i = 0; i < 30; i++) {
            await page.keyboard.press('Tab');
            expect(await insideDialog()).toBe(true);
        }
        await page.keyboard.press('Alt+q');
        await expect(form).toBeVisible();
        expect(page.url()).toContain('patients');

        // Nothing typed: Escape closes at once, and the focus goes back.
        await page.locator('#pf-mobile').focus();
        await page.keyboard.press('Escape');
        await expect(form).toBeHidden();
        await expect.poll(focused).toBe('+ Add Patient');

        await page.keyboard.press('Enter');
        await expect.poll(focused).toBe('pf-name');
        await page.keyboard.type(patientName);
        await page.keyboard.press('Escape');
        await expect(question).toBeVisible();
        await expect.poll(focused).toBe('Keep editing');
        await page.keyboard.press('Escape');
        await expect(question).toBeHidden();
        await expect(form.locator('#pf-name')).toHaveValue(patientName);

        await page.locator('#pf-mobile').focus();
        await page.keyboard.type('9444444444');
        await page.locator('#pf-age').focus();
        await page.keyboard.type('44');
        await page.locator('#pf-gender').focus();
        await page.keyboard.type('F');
        await page.locator('#pf-name').focus();
        await page.keyboard.press('Enter');
        await expect(form).toBeHidden({ timeout: 15000 });
    });

    test('vitals open in the first box, and Tab goes from value to value', async () => {
        const page = ctx.window;
        await page.getByRole('link', { name: 'Queue' }).first().click();
        const row = page.locator('.ag-row', { hasText: patientName });
        const more = row.getByRole('button', { name: /More/ });
        await more.click();
        await page.getByRole('menuitem', { name: 'Record vitals' }).click();
        const dialog = page.getByRole('dialog', { name: 'Record Vitals' });
        await expect(dialog).toBeVisible();
        await expect.poll(focused).toBe('vf-height');

        const order: string[] = [];
        for (const value of ['170', '70', '98.6', '120', '80', '72', '98', '16']) {
            order.push(await focused());
            await page.keyboard.type(value);
            await page.keyboard.press('Tab');
        }
        expect(order).toEqual(['vf-height', 'vf-weight', 'vf-temperature', 'vf-systolic_bp',
            'vf-diastolic_bp', 'vf-pulse', 'vf-spo2', 'vf-respiratory_rate']);

        await page.keyboard.press('Escape');
        const question = page.getByRole('dialog', { name: 'Discard what you typed?' });
        await expect(question).toBeVisible();
        await question.getByRole('button', { name: 'Keep editing' }).click();
        await page.locator('#vf-height').focus();
        await page.keyboard.press('Enter');
        await expect(dialog).toBeHidden({ timeout: 15000 });
    });

    test('the allergy alert is never confirmed by Escape, Enter or a click outside', async () => {
        const page = ctx.window;
        await page.evaluate(async (name: string) => {
            const api = (window as any).electron.db;
            const patient = (await api.getPatients(name))[0];
            await api.saveAllergy({ patient_id: patient.id, substance: 'Penicillin', criticality: 'high', status: 'active' });
        }, patientName);
        await page.locator('.ag-row', { hasText: patientName }).getByRole('button', { name: 'Start Consult' }).click();
        await page.locator('app-visit').waitFor();
        await page.getByTestId('diagnosis-input').fill('Sore throat');
        await page.keyboard.press('Tab');
        await page.getByTestId('rx-medicine-0').fill('Amoxicillin');
        await page.keyboard.press('Tab');
        await page.locator('app-prescription input[aria-label="Dosage"]').first().fill('500mg');
        await page.locator('app-prescription input[aria-label="Duration"]').first().fill('5 days');
        const finish = page.getByRole('button', { name: 'Finish & Exit' });
        const alert = page.getByRole('alertdialog', { name: 'Prescribing Allergy Alert' });
        const override = alert.getByRole('button', { name: 'Acknowledge & Override' });

        await finish.click();
        await expect(alert).toBeVisible();
        await expect.poll(focused).toBe('allergy-override-reason');
        await page.keyboard.type('Tolerated before');
        await page.keyboard.press('Enter');
        await page.mouse.click(5, 5);
        await expect(alert).toBeVisible();
        await expect(override).toBeEnabled();

        await page.keyboard.press('Escape');
        await expect(alert).toBeHidden();
        await expect(page.locator('app-visit')).toBeVisible();
        await expect(page.getByTestId('rx-medicine-0')).toHaveValue('Amoxicillin');

        // Finish with a safe medicine: unsaved notes would keep the app from closing.
        await page.getByTestId('rx-medicine-0').fill('Paracetamol');
        await page.keyboard.press('Tab');
        await page.locator('app-prescription input[aria-label="Dosage"]').first().fill('500mg');
        await page.locator('app-prescription input[aria-label="Duration"]').first().fill('5 days');
        await finish.click();
        await expect(page.locator('app-queue')).toBeVisible({ timeout: 15000 });
    });
});
