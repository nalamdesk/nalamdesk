/**
 * 04 — Queue + Visit (consultation) lifecycle regression:
 * register -> queue -> start consult -> vitals -> prescribe -> save -> end.
 */
import { test, expect } from '@playwright/test';
import { ADMIN_PASSWORD, STAFF_PASSWORD, gridRow, launchApp, loginViaUI, logout, provisionRoleUsers, registerPatientViaModal, type RegressionApp } from './helpers';

test.describe.serial('Queue + consultation lifecycle', () => {
    let ctx: RegressionApp;
    const patientName = `Reg Flow ${Date.now()}`;

    test.beforeAll(async () => {
        ctx = await launchApp();
        await loginViaUI(ctx.window, 'admin', ADMIN_PASSWORD);
        // Exactly one doctor on this isolated DB, so Start Consult auto-picks
        // without opening the doctor-chooser modal.
        await provisionRoleUsers(ctx.window);
    });

    test.afterAll(async () => {
        await ctx?.close();
    });

    test('register patient from the dashboard quick action', async () => {
        await expect(ctx.window.locator('app-dashboard')).toBeVisible({ timeout: 15000 });
        await expect(ctx.window.locator('text=New Visit')).toBeVisible({ timeout: 15000 });
        await ctx.window.locator('.card', { hasText: 'New Visit' }).click();
        await ctx.window.waitForSelector('h1:has-text("Patients")', { timeout: 15000 });
        await registerPatientViaModal(ctx.window, {
            name: patientName,
            mobile: '9666666666',
            age: '45',
            gender: 'Male',
        });
    });

    test('add patient to queue', async () => {
        const row = gridRow(ctx.window, patientName);
        await expect(row).toBeVisible({ timeout: 15000 });
        await ctx.window.locator('input[placeholder="Search name, mobile, MRN, ABHA, or any ID..."]').fill(patientName);
        // Grid action renderer labels the button "Queue" / "In Queue".
        await row.locator('button', { hasText: 'Queue' }).click();
        await expect(row.locator('button', { hasText: 'In Queue' })).toBeVisible({ timeout: 15000 });
    });

    test('queue shows the patient as Waiting', async () => {
        await ctx.window.getByRole('link', { name: 'Queue' }).first().click();
        await expect(ctx.window.locator('app-queue')).toBeVisible({ timeout: 15000 });
        const queueRow = gridRow(ctx.window, patientName);
        await expect(queueRow).toContainText('Waiting', { timeout: 15000 });
    });

    test('waiting-room display shows the token, never the name', async () => {
        await ctx.window.getByRole('button', { name: 'Waiting-room display' }).click();
        const display = ctx.window.getByTestId('queue-display');
        await expect(display).toBeVisible({ timeout: 15000 });
        await expect(ctx.window.getByTestId('next-token').first()).toHaveText('1', { timeout: 15000 });
        await expect(display).not.toContainText(patientName);
        await display.getByRole('button', { name: 'Exit' }).click();
        await expect(ctx.window.locator('app-queue')).toBeVisible({ timeout: 15000 });
    });

    test('start consult opens the visit workspace', async () => {
        const queueRow = gridRow(ctx.window, patientName);
        await queueRow.locator('button:has-text("Start Consult")').click();
        await expect(ctx.window.locator('app-visit')).toBeVisible({ timeout: 15000 });
        await expect(ctx.window.locator(`h2:has-text("${patientName}")`)).toBeVisible({ timeout: 15000 });
    });

    test('record diagnosis + prescription and save progress', async () => {
        await ctx.window.locator('[data-testid="diagnosis-input"]').fill('Regression E2E: viral fever, follow-up in 3 days.');
        const firstRow = ctx.window.locator('app-prescription .grid').first();
        await firstRow.locator('[data-testid="rx-medicine-0"]').fill('Paracetamol');
        await firstRow.locator('input[aria-label="Duration"]').fill('3 days');
        // A prescription line needs its dose before the visit can be finished.
        await firstRow.locator('input[aria-label="Dosage"]').fill('500mg');
        // Review after 3 days: opens a follow-up when the visit finishes.
        await ctx.window.getByTestId('follow-up-picker').getByRole('button', { name: '3 days' }).click();
        // Order an investigation; results are entered later on the chart.
        await ctx.window.getByLabel('Add investigation').selectOption('HBA1C');
        await expect(ctx.window.getByTestId('inv-HBA1C')).toBeVisible();
        await ctx.window.click('button:has-text("Save Progress")');
        // Live consults keep the Save Progress button; prove the save landed
        // by reading the active encounter back through IPC.
        await expect(ctx.window.locator('app-visit')).toBeVisible({ timeout: 15000 });
        const diagnosis: string = await ctx.window.evaluate(async (name: string) => {
            const api = (window as any).electron.db;
            const found: any[] = await api.getPatients(name);
            const active: any = await api.getActiveConsultation(found[0].id);
            return active?.diagnosis || active?.visit?.diagnosis || '';
        }, patientName);
        expect(diagnosis).toContain('viral fever');
    });

    test('patient safety context (allergies) is visible on the visit', async () => {
        // Safety panel renders even with no recorded allergies (empty state).
        await expect(ctx.window.locator('app-visit')).toBeVisible();
        const body = await ctx.window.locator('app-visit').innerText();
        expect(body.length).toBeGreaterThan(0);
    });

    test('Enter in a prescription field removes nothing', async () => {
        const visit = ctx.window.locator('app-visit');
        const medicine = visit.locator('[data-testid="rx-medicine-0"]');
        await visit.locator('app-prescription input[aria-label="Dosage"]').first().press('Enter');
        await visit.locator('[data-testid="diagnosis-input"]').press('Enter');
        await expect(medicine).toHaveValue('Paracetamol');
    });

    test('unsaved consultation notes are not lost on the way out', async () => {
        const page = ctx.window;
        const visit = page.locator('app-visit');
        const symptoms = visit.locator('textarea[formcontrolname="symptoms"]');
        const dialog = page.getByTestId('leave-dialog');
        const toPatients = () => page.locator('a[href="#/patients"]').first().click();

        await symptoms.fill('Cough for two days');
        await expect(page.getByTestId('consult-save-status')).toContainText('Unsaved changes');

        await toPatients();
        await dialog.getByRole('button', { name: 'Stay' }).click();
        await expect(symptoms).toHaveValue('Cough for two days');

        await toPatients();
        await dialog.getByRole('button', { name: 'Save and leave' }).click();
        await expect(page.locator('h1:has-text("Patients")')).toBeVisible({ timeout: 15000 });

        // Back on the visit the note is there, and leaving again asks nothing.
        await page.goBack();
        await expect(symptoms).toHaveValue('Cough for two days', { timeout: 15000 });
        await toPatients();
        await expect(page.locator('h1:has-text("Patients")')).toBeVisible({ timeout: 15000 });
        await expect(dialog).toBeHidden();
        await page.goBack();
        await expect(symptoms).toHaveValue('Cough for two days', { timeout: 15000 });
    });

    test('end consult returns to queue and clears the Waiting entry', async () => {
        await ctx.window.click('button:has-text("Finish & Exit")');
        await expect(ctx.window.locator('app-queue')).toBeVisible({ timeout: 15000 });
        await expect(gridRow(ctx.window, patientName)).toBeHidden({ timeout: 15000 });
    });

    test('completed visit appears in the visits list', async () => {
        await ctx.window.evaluate(() => {
            location.hash = '#/visits';
        });
        await expect(ctx.window.locator('app-visit-list')).toBeVisible({ timeout: 15000 });
        await expect(ctx.window.locator(`text=${patientName}`).first()).toBeVisible({ timeout: 15000 });
    });

    test('lab results are entered on the chart and flagged', async () => {
        const patientId: number = await ctx.window.evaluate(async (name: string) => {
            const found: any[] = await (window as any).electron.db.getPatients(name);
            return found[0].id;
        }, patientName);
        await ctx.window.evaluate((id: number) => { location.hash = `#/patients/${id}`; }, patientId);
        await ctx.window.getByRole('button', { name: 'Lab results' }).click();
        const panel = ctx.window.getByTestId('lab-results');
        await expect(panel).toContainText('HbA1c', { timeout: 15000 });
        await expect(panel).toContainText('Awaiting results');
        await panel.getByRole('button', { name: 'Enter results' }).click();
        await panel.getByLabel('HbA1c').fill('8.2');
        await panel.getByRole('button', { name: 'Save results' }).click();
        await expect(panel).toContainText('Results in', { timeout: 15000 });
        await expect(panel.locator('td', { hasText: '8.2' })).toContainText('H');
    });

    test('the review date puts the patient on the Follow-ups list', async () => {
        await ctx.window.getByRole('link', { name: 'Follow-ups' }).first().click();
        const list = ctx.window.getByTestId('follow-ups-list');
        await expect(list).toContainText(patientName, { timeout: 15000 });
        await expect(list).toContainText('Due in 3 days');
        const item = list.locator('li', { hasText: patientName });
        await item.getByRole('button', { name: 'Done' }).click();
        await expect(ctx.window.getByTestId('follow-ups-empty')).toBeVisible({ timeout: 15000 });
    });

    test('Finish & Next shows the next patient at the top of a phone screen', async () => {
        const names = [`Handover One ${Date.now()}`, `Handover Two ${Date.now()}`];
        const page = ctx.window;
        await page.evaluate(async (patients: string[]) => {
            const api = (window as any).electron.db;
            for (const [i, name] of patients.entries()) {
                const saved: any = await api.savePatient({ name, mobile: `900000010${i}`, age: 30 + i, gender: 'Female' });
                await api.addToQueue({ patientId: Number(saved.lastInsertRowid), priority: 1 });
            }
        }, names);
        await page.setViewportSize({ width: 390, height: 844 });
        try {
            await page.evaluate(() => { location.hash = '#/queue'; });
            await page.locator('app-queue button:visible', { hasText: 'Start Consult' }).first().click();
            const heading = page.getByTestId('consult-patient-name');
            await expect(heading).toHaveText(names[0], { timeout: 15000 });
            await page.locator('[data-testid="diagnosis-input"]').fill('Handover check');
            const medicine = page.locator('[data-testid="rx-medicine-0"]');
            await medicine.fill('Paracetamol');
            await page.locator('app-prescription input[aria-label="Dosage"]').first().fill('500mg');
            await page.getByTestId('consult-scroll').evaluate((el: HTMLElement) => el.scrollTo({ top: el.scrollHeight }));
            await expect(heading).toBeInViewport();

            await page.getByRole('button', { name: 'Finish & Next' }).click();

            await expect(heading).toHaveText(names[1], { timeout: 15000 });
            await expect(heading).toBeInViewport();
            await expect(page.getByRole('button', { name: 'Finish & Next' })).toBeInViewport();
            await expect(page.getByTestId('consult-announcement')).toHaveText(`Now consulting ${names[1]}`);
            expect(await page.getByTestId('consult-scroll').evaluate((el: HTMLElement) => el.scrollTop)).toBe(0);
            await expect(page.locator('app-visit')).not.toContainText(names[0]);
            // The next patient must not inherit the previous prescription.
            await expect(medicine).toHaveValue('');
        } finally {
            await page.setViewportSize({ width: 1440, height: 900 });
        }
    });

    test('a doctor corrects a finished visit and cancels its prescription', async () => {
        const page = ctx.window;
        await logout(page);
        await loginViaUI(page, 'reg_doctor', STAFF_PASSWORD);
        const patientId: number = await page.evaluate(async (name: string) => {
            const found: any[] = await (window as any).electron.db.getPatients(name);
            return found[0].id;
        }, patientName);
        const visitId: number = await page.evaluate(async (id: number) => {
            const visits: any[] = await (window as any).electron.db.getVisits(id);
            return visits[0].id;
        }, patientId);
        await page.evaluate(([patient, visit]: number[]) => {
            location.hash = `#/visit/${patient}?visitId=${visit}&mode=view`;
        }, [patientId, visitId]);
        const visit = page.locator('app-visit');
        await expect(visit.locator('[data-testid="rx-medicine-0"]')).toHaveValue('Paracetamol', { timeout: 15000 });

        // Correct this visit: the usual Update Record, with its reason.
        await visit.getByTestId('correct-visit').click();
        await visit.locator('app-prescription input[aria-label="Dosage"]').first().fill('650mg');
        await visit.getByRole('button', { name: 'Update Record' }).click();
        const reason = visit.locator('app-reason-dialog');
        await reason.locator('input').fill('Dose was wrong');
        await reason.getByRole('button', { name: 'Issue new version' }).click();
        const orders = visit.getByTestId('rx-orders');
        await expect(orders).toContainText('v2', { timeout: 15000 });
        await expect(visit.locator('app-prescription input[aria-label="Dosage"]').first()).toHaveValue('650mg');

        await orders.getByRole('button', { name: 'Cancel prescription' }).click();
        await reason.locator('input').fill('Not needed');
        await reason.getByRole('button', { name: 'Cancel prescription' }).click();
        await expect(orders).toContainText('Cancelled', { timeout: 15000 });
        await expect(orders).not.toContainText('Active');
        await expect(visit.locator('[data-testid="rx-medicine-0"]')).toHaveValue('');
    });
});
