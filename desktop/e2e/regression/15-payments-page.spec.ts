/**
 * 15 — The Payments page: a fee-only finished visit goes from the list to a
 * printed receipt in two clicks and no typing, and the day's totals follow.
 */
import { test, expect } from '@playwright/test';
import { ADMIN_PASSWORD, launchApp, loginViaUI, provisionRoleUsers, type RegressionApp } from './helpers';

test.describe.serial('Payments page', () => {
    let ctx: RegressionApp;
    const stamp = Date.now();
    const patientName = `Test Payments ${stamp}`;

    test.beforeAll(async () => {
        ctx = await launchApp();
        await loginViaUI(ctx.window, 'admin', ADMIN_PASSWORD);
        await provisionRoleUsers(ctx.window);
        await ctx.window.evaluate(async (name: string) => {
            const api = (window as any).electron.db;
            await api.savePatient({ name, mobile: '9555555515', age: 41, gender: 'Male' });
            const patient = (await api.getPatients(name))[0];
            const doctor = (await api.getDoctors())[0];
            await api.addToQueue({ patientId: patient.id, priority: 1 });
            const entry = (await api.getQueue()).find((item: any) => item.patient_id === patient.id);
            const encounter = await api.beginConsultation({
                patientId: patient.id, queueEntryId: entry.id, startRequestId: `payments-${name}`,
                doctorId: doctor.id, attributionReason: 'Regression setup'
            });
            await api.completeConsultation({ encounterId: encounter.id, visit: { diagnosis: 'Private finding', amount_paid: 300, prescription: [] } });
        }, patientName);
        await ctx.window.getByRole('link', { name: 'Payments' }).click();
    });

    test.afterAll(async () => {
        await ctx?.close();
    });

    test('takes the fee and prints the receipt in two clicks', async () => {
        const page = ctx.window.locator('app-payments');
        const row = page.getByTestId('payments-list').locator('tbody tr', { hasText: patientName });
        await expect(row).toContainText('No invoice yet');
        await expect(row).toContainText('₹300');
        await expect(page).not.toContainText('Private finding');
        // The system print dialog is the operating system's; record that it was asked for.
        await ctx.window.evaluate(() => { (window as any).printed = 0; window.print = () => { (window as any).printed++; }; });

        await row.click();
        await page.getByTestId('take-and-print').click();

        const receipt = ctx.window.locator('.billing-receipt-print');
        await expect(receipt).toContainText('Payment receipt');
        await expect(receipt).not.toContainText('DUPLICATE');
        await expect(receipt).toContainText(patientName);
        await expect.poll(() => ctx.window.evaluate(() => (window as any).printed)).toBe(1);
        await receipt.getByRole('button', { name: 'Close' }).click();

        await expect(page.getByTestId('desk-state')).toHaveText('Paid');
        await expect(page.getByTestId('take-and-print')).toHaveCount(0);
        await page.getByRole('button', { name: /^Paid \(/ }).click();
        await expect(row).toContainText('Paid');
    });

    test('a UPI payment without a reference is listed for review and opens its receipt', async () => {
        const page = ctx.window.locator('app-payments');
        const desk = page.getByTestId('payment-desk');
        await desk.getByRole('button', { name: 'Add charge' }).click();
        await desk.getByLabel('Charge description').fill('Dressing');
        await desk.getByLabel('Rate').fill('50');
        await desk.getByRole('button', { name: 'UPI' }).click();
        await desk.getByTestId('take-only').click();
        await expect(desk.getByTestId('desk-state')).toHaveText('Paid');
        await expect(ctx.window.locator('.billing-receipt-print')).toHaveCount(0);

        const line = page.getByTestId('review-line').filter({ hasText: '₹50' });
        await expect(line).toContainText('missing ref');
        await line.click();
        const receipt = ctx.window.locator('.billing-receipt-print');
        await expect(receipt).toContainText('Dressing');
        await expect(receipt).toContainText('DUPLICATE');
        await receipt.getByRole('button', { name: 'Close' }).click();
    });

    test('the Visits list shows what was paid, and the dashboard card leads back', async () => {
        await ctx.window.getByRole('link', { name: 'Visits' }).first().click();
        const visit = ctx.window.locator('.ag-row', { hasText: patientName });
        await expect(visit.locator('[col-id="billed"]')).toHaveText('₹350');
        await expect(visit.locator('[col-id="paid"]')).toHaveText('₹350');

        await ctx.window.getByRole('link', { name: 'Dashboard' }).click();
        await ctx.window.getByTestId('collection-card').click();
        await expect(ctx.window.locator('app-payments')).toBeVisible();
    });
});
