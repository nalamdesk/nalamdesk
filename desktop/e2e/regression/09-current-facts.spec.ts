/**
 * 09 — Staff screens show what is stored, and stay current while open:
 * token after queueing, abnormal vitals on an open queue, the stored fee,
 * and today's confirmed bookings.
 */
import { test, expect } from '@playwright/test';
import { ADMIN_PASSWORD, gridRow, launchApp, loginViaUI, provisionRoleUsers, type RegressionApp } from './helpers';

test.describe.serial('Current facts on staff screens', () => {
    let ctx: RegressionApp;
    const walkIn = `Test Walkin ${Date.now()}`;

    test.beforeAll(async () => {
        ctx = await launchApp();
        await loginViaUI(ctx.window, 'admin', ADMIN_PASSWORD);
        await provisionRoleUsers(ctx.window);
    });

    test.afterAll(async () => {
        await ctx?.close();
    });

    const goTo = async (link: string, page: string) => {
        await ctx.window.getByRole('link', { name: link }).first().click();
        await expect(ctx.window.locator(page)).toBeVisible({ timeout: 15000 });
    };

    test('Save & Add to Queue says the token', async () => {
        await goTo('Patients', 'app-patient-list');
        await ctx.window.click('button:has-text("Add Patient")');
        const modal = ctx.window.locator('div.fixed').filter({ has: ctx.window.locator('form') });
        await modal.locator('input[formControlName="name"]').fill(walkIn);
        await modal.locator('input[formControlName="mobile"]').fill('9444444444');
        await modal.locator('input[formControlName="age"]').fill('40');
        await modal.locator('select[formControlName="gender"]').selectOption('Male');
        await modal.getByRole('button', { name: /Add to Queue/ }).click();
        await expect(ctx.window.getByRole('status').getByText(`${walkIn} added. Token 1`)).toBeVisible({ timeout: 15000 });
    });

    test('an open queue shows new abnormal vitals without leaving the page', async () => {
        await goTo('Queue', 'app-queue');
        const row = gridRow(ctx.window, walkIn);
        await expect(row).toContainText('Waiting', { timeout: 15000 });
        await expect(row).not.toContainText('Abnormal Vitals');

        // Saved from elsewhere: the screen learns of it on its next refresh.
        await ctx.window.evaluate(async (name: string) => {
            const api = (window as any).electron.db;
            const entry = (await api.getQueue()).find((q: any) => q.patient_name === name);
            await api.saveVitals({ patient_id: entry.patient_id, queue_entry_id: entry.id, systolic_bp: 200, diastolic_bp: 120 });
        }, walkIn);
        await expect(row).toContainText('Abnormal Vitals', { timeout: 40000 });
    });

    test('saving settings keeps the stored consultation fee', async () => {
        const general = async () => {
            await goTo('Settings', 'app-settings');
            await ctx.window.locator('app-settings nav').getByRole('button', { name: 'General' }).click();
        };
        await general();
        const fee = ctx.window.locator('#consultation-fee');
        const save = ctx.window.getByRole('button', { name: 'Save Changes' }).first();
        await expect(save).toBeEnabled({ timeout: 15000 });
        await fee.fill('300');
        await save.click();
        await expect(ctx.window.getByText('Saved successfully')).toBeVisible({ timeout: 15000 });

        // Open the page again: the stored fee is shown and survives another save.
        await goTo('Patients', 'app-patient-list');
        await general();
        await expect(fee).toHaveValue('300', { timeout: 15000 });
        await save.click();
        await ctx.window.locator('app-settings nav').getByRole('button', { name: 'Data & Backup' }).click();
        const time = ctx.window.locator('input[type="time"]').first();
        await time.fill('22:15');
        await time.dispatchEvent('change');
        await expect.poll(async () => ctx.window.evaluate(async () => {
            const s = await (window as any).electron.db.getSettings();
            return `${s.backup_schedule} ${s.consultation_fee}`;
        }), { timeout: 15000 }).toBe('22:15 300');
    });

    test('the dashboard lists today\'s confirmed bookings and checks one in', async () => {
        await ctx.window.evaluate(async () => {
            const api = (window as any).electron.db;
            const day = new Date();
            const pad = (n: number) => String(n).padStart(2, '0');
            const date = `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`;
            for (let i = 1; i <= 8; i++) {
                await api.savePatient({ name: `Booked Person ${i}`, mobile: `93000000${pad(i)}`, age: 30, gender: 'Female' });
                const patient = (await api.getPatients(`Booked Person ${i}`))[0];
                const made = await api.saveAppointment({ patient_id: patient.id, date, time: `1${i}:00` });
                await api.transitionAppointment({ id: Number(made.lastInsertRowid), to: 'confirmed' });
            }
        });
        await goTo('Dashboard', 'app-dashboard');
        const card = ctx.window.locator('app-dashboard .card', { hasText: "Today's Appointments" });
        await expect(card.getByRole('button', { name: 'Check in' })).toHaveCount(8, { timeout: 15000 });

        await card.getByRole('button', { name: 'Check in' }).first().click();
        await ctx.window.locator('app-universal-dialog').getByRole('button', { name: 'Check in' }).click();
        await expect(ctx.window.getByRole('status').getByText('Booked Person 1 added. Token 2')).toBeVisible({ timeout: 15000 });
        await expect(card.getByRole('button', { name: 'Check in' })).toHaveCount(7, { timeout: 15000 });
    });
});
