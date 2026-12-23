/**
 * 11 — The consultation beside its history: past visits open while a note is
 * half typed, and Finish & Print closes the visit and then moves on.
 */
import { test, expect } from '@playwright/test';
import { ADMIN_PASSWORD, launchApp, loginViaUI, provisionRoleUsers, type RegressionApp } from './helpers';

test.describe.serial('Past visits during a consultation', () => {
    let ctx: RegressionApp;
    const patientName = `Test History ${Date.now()}`;

    test.beforeAll(async () => {
        ctx = await launchApp();
        await loginViaUI(ctx.window, 'admin', ADMIN_PASSWORD);
        await provisionRoleUsers(ctx.window);
        await ctx.window.evaluate(async (name: string) => {
            const api = (window as any).electron.db;
            await api.savePatient({ name, mobile: '9555555511', age: 58, gender: 'Female' });
            const patient = (await api.getPatients(name))[0];
            const doctor = (await api.getDoctors())[0];
            const visits = [
                { symptoms: 'Cough for a week', examination_notes: 'Chest clear', diagnosis: 'Acute bronchitis', medicine: 'Azithromycin' },
                { symptoms: 'Sugar review', examination_notes: 'Feet normal', diagnosis: 'Type 2 diabetes mellitus', medicine: 'Metformin' },
            ];
            for (const [index, visit] of visits.entries()) {
                await api.addToQueue({ patientId: patient.id, priority: 1 });
                const entry = (await api.getQueue()).find((item: any) => item.patient_id === patient.id && item.status === 'waiting');
                const encounter = await api.beginConsultation({
                    patientId: patient.id, queueEntryId: entry.id, startRequestId: `history-${name}-${index}`,
                    doctorId: doctor.id, attributionReason: 'Regression setup'
                });
                const { medicine, ...notes } = visit;
                await api.completeConsultation({
                    encounterId: encounter.id,
                    visit: {
                        ...notes,
                        prescription: [{ medicine, form: 'Tab', dosage: '500mg', route: 'Oral', frequency: '1-0-1', duration: '5 days', instruction: 'After Food' }]
                    }
                });
            }
            await api.addToQueue({ patientId: patient.id, priority: 1 });
        }, patientName);
        await ctx.window.getByRole('link', { name: 'Queue' }).first().click();
        await ctx.window.locator('.ag-row', { hasText: patientName }).getByRole('button', { name: 'Start Consult' }).click();
        await expect(ctx.window.locator('app-visit')).toBeVisible({ timeout: 15000 });
    });

    test.afterAll(async () => {
        await ctx?.close();
    });

    test('two past visits open while a note is half typed', async () => {
        const page = ctx.window;
        const notes = page.locator('textarea[formcontrolname="symptoms"]');
        await notes.click();
        await notes.pressSequentially('Feet burn at night');
        for (let i = 0; i < 6; i++) await page.keyboard.press('ArrowLeft');

        const visits = page.getByTestId('past-visit');
        await expect(visits).toHaveCount(2);
        // The last visit is open already, with its notes and full medicine line.
        await expect(visits.nth(0)).toContainText('Feet normal');
        await expect(visits.nth(0)).toContainText('Metformin 500mg, Tab, Oral, 1-0-1, 5 days, After Food');
        await visits.nth(1).getByRole('button', { name: /Acute bronchitis/ }).click();
        await expect(visits.nth(1)).toContainText('Chest clear');
        await expect(visits.nth(0)).toContainText('Feet normal');

        await expect(notes).toHaveValue('Feet burn at night');
        expect(await notes.evaluate((el: HTMLTextAreaElement) => el.selectionStart)).toBe('Feet burn at night'.length - 6);
        // Nothing is opened in place of today's chart during a consultation.
        await expect(page.getByTestId('open-visit')).toHaveCount(0);
    });

    test('a past diagnosis and medicines are copied, never the notes', async () => {
        const page = ctx.window;
        await page.getByTestId('past-visit').nth(1).getByTestId('copy-visit').click();
        await expect(page.getByTestId('diagnosis-input')).toHaveValue('Acute bronchitis');
        await expect(page.getByTestId('rx-medicine-0')).toHaveValue('Azithromycin');
        await expect(page.locator('textarea[formcontrolname="symptoms"]')).toHaveValue('Feet burn at night');
    });

    test('Finish & Print closes the visit, then returns to the queue', async () => {
        const page = ctx.window;
        await page.getByTestId('finish-print').click();
        const dialog = page.getByTestId('finished-dialog');
        await expect(dialog).toContainText('The prescription PDF is ready.', { timeout: 15000 });
        await dialog.getByRole('button', { name: 'Back to Queue' }).click();
        await expect(page.locator('app-queue')).toBeVisible();
    });
});
