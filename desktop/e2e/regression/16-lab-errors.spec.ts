/**
 * 16 — Finishing without a diagnosis is pointed out but allowed, and lab values
 * typed on the wrong chart can be marked entered-in-error.
 */
import { test, expect } from '@playwright/test';
import { ADMIN_PASSWORD, launchApp, loginViaUI, provisionRoleUsers, type RegressionApp } from './helpers';

test.describe.serial('Missing diagnosis and wrong lab results', () => {
    let ctx: RegressionApp;
    const patientName = `Test Labs ${Date.now()}`;

    test.beforeAll(async () => {
        ctx = await launchApp();
        await loginViaUI(ctx.window, 'admin', ADMIN_PASSWORD);
        await provisionRoleUsers(ctx.window);
        await ctx.window.evaluate(async (name: string) => {
            const api = (window as any).electron.db;
            await api.savePatient({ name, mobile: '9555555516', age: 50, gender: 'Male' });
            const patient = (await api.getPatients(name))[0];
            const doctor = (await api.getDoctors())[0];
            await api.addToQueue({ patientId: patient.id, priority: 1 });
            const entry = (await api.getQueue()).find((item: any) => item.patient_id === patient.id);
            const encounter = await api.beginConsultation({
                patientId: patient.id, queueEntryId: entry.id, startRequestId: `labs-${name}`,
                doctorId: doctor.id, attributionReason: 'Regression setup'
            });
            await api.saveConsultationProgress({ encounterId: encounter.id,
                visit: { symptoms: 'Tired', prescription: [], investigations: [{ code: 'CBC', name: 'CBC' }] } });
        }, patientName);
        await ctx.window.getByRole('link', { name: 'Queue' }).first().click();
        await ctx.window.locator('.ag-row', { hasText: patientName }).getByRole('button', { name: /Resume|Consult/ }).click();
        await expect(ctx.window.locator('app-visit')).toBeVisible({ timeout: 15000 });
    });

    test.afterAll(async () => {
        await ctx?.close();
    });

    test('Finish asks about a missing diagnosis and still allows it', async () => {
        const window = ctx.window;
        await window.getByRole('button', { name: 'Finish & Exit' }).click();
        const dialog = window.getByRole('dialog').filter({ hasText: 'No diagnosis recorded' });
        await dialog.getByRole('button', { name: 'Add diagnosis' }).click();
        await expect(window.getByTestId('diagnosis-input')).toBeFocused();

        await window.getByRole('button', { name: 'Finish & Exit' }).click();
        await dialog.getByRole('button', { name: 'Finish without diagnosis' }).click();
        await expect(window.locator('app-queue')).toBeVisible({ timeout: 15000 });
    });

    test('a result typed on the wrong chart is marked entered in error', async () => {
        const window = ctx.window;
        await window.evaluate(async (name: string) => {
            const api = (window as any).electron.db;
            const patient = (await api.getPatients(name))[0];
            const order = (await api.getLabOrders(patient.id))[0];
            await api.saveLabResults({ orderId: order.id, values: [{ analyte_code: 'HB', analyte_name: 'Haemoglobin', value: '6.1' }] });
        }, patientName);
        await window.getByRole('link', { name: 'Patients' }).first().click();
        await window.locator('input[placeholder="Search name, mobile, MRN, ABHA, or any ID..."]').fill(patientName);
        await window.locator('.ag-row', { hasText: patientName }).locator('.ag-cell').filter({ hasText: patientName }).click();
        await window.getByRole('button', { name: 'Lab results', exact: true }).click();

        const panel = window.getByTestId('lab-results');
        await expect(panel).toContainText('6.1');
        await panel.getByRole('button', { name: 'Mark entered in error' }).click();
        await window.getByPlaceholder('e.g. The report belongs to another patient').fill('Another patient’s report');
        await window.getByRole('dialog').getByRole('button', { name: 'Mark entered in error' }).click();

        await expect(panel).toContainText('Awaiting results');
        await expect(panel).not.toContainText('6.1');
        await expect(panel.getByTestId('lab-error')).toContainText('Another patient’s report');
    });
});
