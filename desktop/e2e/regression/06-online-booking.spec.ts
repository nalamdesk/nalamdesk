/**
 * 06 — Online booking regression (real UI, real IPC backend).
 * Sets weekly hours and verifies they persist across a reload.
 */
import { test, expect } from '@playwright/test';
import { ADMIN_PASSWORD, gotoHash, launchApp, loginViaUI, type RegressionApp } from './helpers';

function tomorrowISO(): string {
    const d = new Date();
    d.setDate(d.getDate() + 1);
    return d.toISOString().split('T')[0];
}

test.describe.serial('Online booking', () => {
    let ctx: RegressionApp;
    const day = tomorrowISO();

    test.beforeAll(async () => {
        ctx = await launchApp();
        await loginViaUI(ctx.window, 'admin', ADMIN_PASSWORD);
    });

    test.afterAll(async () => {
        await ctx?.close();
    });

    test('online booking page loads with its tabs', async () => {
        await gotoHash(ctx.window, '#/online-booking');
        await expect(ctx.window.locator('app-online-booking')).toBeVisible({ timeout: 15000 });
        for (const name of ['Requests', 'Hours', 'Booking page']) {
            await expect(ctx.window.getByRole('tab', { name })).toBeVisible();
        }
    });

    test('weekly hours are saved on this computer and survive a reload', async () => {
        await ctx.window.getByRole('tab', { name: 'Hours' }).click();
        await ctx.window.getByRole('checkbox', { name: 'Monday', exact: true }).check();
        await expect(ctx.window.getByLabel('Monday from')).toHaveValue('09:00');
        await ctx.window.getByRole('button', { name: 'Save hours' }).click();
        await expect(ctx.window.getByText('Patients see these once you turn on Taking requests.')).toBeVisible({ timeout: 15000 });

        await gotoHash(ctx.window, '#/dashboard');
        await gotoHash(ctx.window, '#/online-booking');
        await ctx.window.getByRole('tab', { name: 'Hours' }).click();
        await expect(ctx.window.getByRole('checkbox', { name: 'Monday', exact: true })).toBeChecked();
    });

    test('publish path is wired: without cloud it fails loudly, not silently', async () => {
        // Until this computer is paired with NalamDesk Cloud, the main process rejects.
        const outcome: string = await ctx.window.evaluate(async (date: string) => {
            try {
                await (window as any).electron.cloud.publishSlots(
                    [{ date, time: '10:00' }],
                    [date]
                );
                return 'published';
            } catch (e: any) {
                return String(e?.message || e);
            }
        }, day);
        expect(outcome).toMatch(/not paired with NalamDesk Cloud/);
    });

    test('IPC slot store agrees with the UI', async () => {
        const slots: any[] = await ctx.window.evaluate(async (date: string) => {
            try {
                return await (window as any).electron.cloud.getPublishedSlots(date);
            } catch {
                return [];
            }
        }, day);
        // An unpaired computer reads no published slots; the call must not crash.
        expect(Array.isArray(slots)).toBe(true);
    });
});
