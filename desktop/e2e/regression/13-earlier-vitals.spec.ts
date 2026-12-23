/**
 * 13 — Vitals from an earlier visit are shown with their date and are never
 * pre-filled, amended or written into today's notes.
 */
import { test, expect } from '@playwright/test';
import { ADMIN_PASSWORD, launchApp, loginViaUI, provisionRoleUsers, type RegressionApp } from './helpers';

test.describe.serial('Vitals from an earlier visit', () => {
    let ctx: RegressionApp;
    let patientId = 0;
    const patientName = `Test Vitals ${Date.now()}`;

    test.beforeAll(async () => {
        ctx = await launchApp();
        await loginViaUI(ctx.window, 'admin', ADMIN_PASSWORD);
        await provisionRoleUsers(ctx.window);
        patientId = await ctx.window.evaluate(async (name: string) => {
            const api = (window as any).electron.db;
            await api.savePatient({ name, mobile: '9555555513', age: 61, gender: 'Male' });
            const patient = (await api.getPatients(name))[0];
            const doctor = (await api.getDoctors())[0];
            await api.addToQueue({ patientId: patient.id, priority: 1 });
            const entry = (await api.getQueue()).find((item: any) => item.patient_id === patient.id);
            const encounter = await api.beginConsultation({
                patientId: patient.id, queueEntryId: entry.id, startRequestId: `vitals-${name}`,
                doctorId: doctor.id, attributionReason: 'Regression setup'
            });
            await api.saveVitals({ patient_id: patient.id, visit_id: encounter.id, systolic_bp: 150, diastolic_bp: 95, pulse: 96 });
            await api.completeConsultation({ encounterId: encounter.id, visit: { diagnosis: 'Hypertension', prescription: [] } });
            await api.addToQueue({ patientId: patient.id, priority: 1 });
            return patient.id;
        }, patientName);
        await ctx.window.getByRole('link', { name: 'Queue' }).first().click();
        await ctx.window.locator('.ag-row', { hasText: patientName }).getByRole('button', { name: 'Start Consult' }).click();
        await expect(ctx.window.locator('app-visit')).toBeVisible({ timeout: 15000 });
    });

    test.afterAll(async () => {
        await ctx?.close();
    });

    test('are dated, and recording starts from an empty form', async () => {
        const page = ctx.window;
        await expect(page.getByTestId('vitals-earlier')).toContainText('Last recorded');
        await expect(page.locator('textarea[formcontrolname="examination_notes"]')).toHaveValue('');

        await page.getByTestId('vitals-pill').click();
        const dialog = page.getByRole('dialog', { name: 'Record Vitals' });
        await expect(dialog).toBeVisible();
        await expect(dialog.locator('#vf-pulse')).toHaveValue('');
        await dialog.locator('#vf-pulse').fill('72');
        await dialog.getByRole('button', { name: /Save/ }).click();
        await expect(dialog).toHaveCount(0);

        await expect(page.getByTestId('vitals-earlier')).toHaveCount(0);
        await expect(page.getByTestId('vitals-pill')).toContainText('72');
        const readings = await page.evaluate((id: number) => (window as any).electron.db.getVitalsHistory(id), patientId);
        expect(readings.map((reading: any) => [reading.pulse, reading.status, reading.replaces_id]))
            .toEqual([[72, 'final', null], [96, 'final', null]]);
    });

    test('today\'s reading can still be amended', async () => {
        const page = ctx.window;
        await page.getByTestId('vitals-pill').click();
        const dialog = page.getByRole('dialog', { name: 'Amend Vitals Observation' });
        await expect(dialog.locator('#vf-pulse')).toHaveValue('72');
    });
});
