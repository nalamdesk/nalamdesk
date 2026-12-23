/**
 * 14 — Billing a finished visit: the fee alone can be invoiced, the amount is
 * filled in, and the receipt comes straight after the payment.
 */
import { test, expect } from '@playwright/test';
import { ADMIN_PASSWORD, launchApp, loginViaUI, provisionRoleUsers, type RegressionApp } from './helpers';

test.describe.serial('Billing a finished visit', () => {
    let ctx: RegressionApp;
    const patientName = `Test Billing ${Date.now()}`;

    test.beforeAll(async () => {
        ctx = await launchApp();
        await loginViaUI(ctx.window, 'admin', ADMIN_PASSWORD);
        await provisionRoleUsers(ctx.window);
        await ctx.window.evaluate(async (name: string) => {
            const api = (window as any).electron.db;
            await api.savePatient({ name, mobile: '9555555514', age: 45, gender: 'Female' });
            const patient = (await api.getPatients(name))[0];
            const doctor = (await api.getDoctors())[0];
            await api.addToQueue({ patientId: patient.id, priority: 1 });
            const entry = (await api.getQueue()).find((item: any) => item.patient_id === patient.id);
            const encounter = await api.beginConsultation({
                patientId: patient.id, queueEntryId: entry.id, startRequestId: `billing-${name}`,
                doctorId: doctor.id, attributionReason: 'Regression setup'
            });
            await api.completeConsultation({ encounterId: encounter.id, visit: { diagnosis: 'Fever', amount_paid: 300, prescription: [] } });
        }, patientName);
        await ctx.window.getByRole('link', { name: 'Visits' }).first().click();
        await ctx.window.locator('.ag-row', { hasText: patientName }).locator('.ag-cell').filter({ hasText: patientName }).click();
        await expect(ctx.window.locator('app-billing-panel')).toBeVisible({ timeout: 15000 });
    });

    test.afterAll(async () => {
        await ctx?.close();
    });

    test('invoice the fee, take cash and get an original receipt', async () => {
        const panel = ctx.window.locator('app-billing-panel');
        await expect(panel.getByTestId('fee-line').locator('input')).toHaveValue('300');
        await panel.getByRole('button', { name: 'Create invoice' }).click();
        const invoice = panel.getByTestId('invoice');
        await expect(invoice).toContainText('Consultation fee');
        await expect(invoice.getByLabel('Amount', { exact: true })).toHaveValue('300');
        await invoice.getByRole('button', { name: 'Record payment' }).click();

        const receipt = ctx.window.locator('.billing-receipt-print');
        await expect(receipt).toContainText('Payment receipt');
        await expect(receipt).not.toContainText('DUPLICATE');
        await expect(receipt).toContainText(patientName);
        await receipt.getByRole('button', { name: 'Close' }).click();

        await expect(invoice).toContainText('paid');
        await expect(invoice.getByRole('button', { name: 'Refund' })).toBeVisible();
        await invoice.getByRole('button', { name: 'Print last receipt' }).click();
        await expect(receipt).toContainText('DUPLICATE');
        await receipt.getByRole('button', { name: 'Close' }).click();
    });
});
