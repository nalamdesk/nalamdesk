/**
 * 10 — Prescribing from the keyboard: a diagnosis and two medicines with no
 * mouse, no accidental pick, and every value readable at desktop widths.
 */
import { test, expect } from '@playwright/test';
import { ADMIN_PASSWORD, launchApp, loginViaUI, provisionRoleUsers, type RegressionApp } from './helpers';

/** Fields whose value is wider than the space for it. */
function clippedFields(): string[] {
    const canvas = document.createElement('canvas').getContext('2d') as CanvasRenderingContext2D;
    const clipped: string[] = [];
    document.querySelectorAll<HTMLElement>('app-prescription .rx-row').forEach((row) => {
        row.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('input, select, textarea').forEach((field) => {
            const name = field.getAttribute('aria-label') || '';
            const style = getComputedStyle(field);
            if (field instanceof HTMLSelectElement) {
                canvas.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
                const text = field.options[field.selectedIndex]?.text ?? '';
                const room = field.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
                if (canvas.measureText(text).width > room + 0.5) clipped.push(`${name}: ${text}`);
            } else if (field instanceof HTMLTextAreaElement) {
                if (field.scrollHeight > field.clientHeight + 1) clipped.push(`${name}: ${field.value}`);
            } else if (field.value && field.scrollWidth > field.clientWidth + 1) {
                clipped.push(`${name}: ${field.value}`);
            }
        });
    });
    return clipped;
}

test.describe.serial('Prescribing from the keyboard', () => {
    let ctx: RegressionApp;
    const patientName = `Test Keyboard ${Date.now()}`;

    test.beforeAll(async () => {
        ctx = await launchApp();
        await loginViaUI(ctx.window, 'admin', ADMIN_PASSWORD);
        await provisionRoleUsers(ctx.window);
        await ctx.window.evaluate(async (name: string) => {
            const api = (window as any).electron.db;
            await api.savePatient({ name, mobile: '9555555555', age: 52, gender: 'Male' });
            const patient = (await api.getPatients(name))[0];
            await api.addToQueue({ patientId: patient.id, priority: 1 });
        }, patientName);
        await ctx.window.getByRole('link', { name: 'Queue' }).first().click();
        await ctx.window.locator('.ag-row', { hasText: patientName }).getByRole('button', { name: 'Start Consult' }).click();
        await expect(ctx.window.locator('app-visit')).toBeVisible({ timeout: 15000 });
    });

    test.afterAll(async () => {
        await ctx?.close();
    });

    test('a diagnosis and two medicines go in without the mouse', async () => {
        const page = ctx.window;
        const focused = () => page.evaluate(() => {
            const el = document.activeElement as HTMLElement;
            return el?.getAttribute('data-testid') || el?.getAttribute('aria-label') || el?.tagName;
        });
        const tabTo = async (target: string) => {
            for (let i = 0; i < 25 && (await focused()) !== target; i++) await page.keyboard.press('Tab');
            expect(await focused()).toBe(target);
        };
        const listbox = page.getByRole('listbox');

        const diagnosis = page.getByTestId('diagnosis-input');
        await diagnosis.focus();
        await expect(listbox).toHaveCount(0);
        await page.keyboard.type('Viral fever');
        await expect(listbox).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(listbox).toHaveCount(0);
        await expect(diagnosis).toHaveValue('Viral fever');

        await tabTo('rx-medicine-0');
        await page.keyboard.type('Paracetamol');
        await expect(listbox.getByRole('option').first()).toBeVisible({ timeout: 15000 });
        await page.keyboard.press('ArrowDown');
        await page.keyboard.press('Enter');
        await expect.poll(focused).toBe('Dosage');
        await page.keyboard.press('ControlOrMeta+A');
        await page.keyboard.type('650mg');
        await tabTo('rx-refills-0');
        await page.keyboard.press('Enter');
        await expect.poll(focused).toBe('rx-medicine-1');

        await page.keyboard.type('Cetirizine');
        await page.keyboard.press('Tab');
        await tabTo('Dosage');
        await page.keyboard.type('10mg');

        // A third line with a name that is in no catalog: Enter takes nothing.
        await tabTo('rx-refills-1');
        await page.keyboard.press('Enter');
        await expect.poll(focused).toBe('rx-medicine-2');
        await page.keyboard.type('xyz');
        await expect(listbox.getByRole('option', { name: /Add new/ })).toBeVisible({ timeout: 15000 });
        await page.keyboard.press('Enter');
        await expect(listbox).toHaveCount(0);
        await expect(page.getByTestId('rx-medicine-2')).toHaveValue('xyz');
        await expect(page.getByTestId('rx-free-text-2')).toBeVisible();
        expect(await page.evaluate(async () => (await (window as any).electron.db.searchMedicines('xyz')).length)).toBe(0);
        await tabTo('Remove medicine');
        await page.keyboard.press('Enter');
        await expect(page.getByTestId('rx-medicine-2')).toHaveCount(0);

        await expect(page.getByTestId('rx-medicine-0')).toHaveValue(/Crocin|Paracetamol/);
        await expect(page.getByTestId('rx-medicine-1')).toHaveValue('Cetirizine');
    });

    test('every value fits its box at desktop widths', async () => {
        const page = ctx.window;
        const long = 'Amoxicillin and Potassium Clavulanate Oral Suspension 228.5mg per 5ml';
        await page.getByTestId('rx-medicine-1').fill(long);
        await page.keyboard.press('Escape');
        await page.locator('select[aria-label="Route of administration"]').nth(0).selectOption('Topical');
        await page.locator('select[aria-label="Dosage form"]').nth(0).selectOption('Oint');
        await page.locator('select[aria-label="Instructions"]').nth(0).selectOption('Empty Stomach');
        await page.locator('input[aria-label="Duration"]').nth(0).fill('2 weeks');
        for (const [width, height] of [[1366, 768], [1440, 900], [1920, 1080]]) {
            await page.setViewportSize({ width, height });
            await expect.poll(() => page.evaluate(clippedFields), { message: `${width}px` }).toEqual([]);
            const medicine = await page.getByTestId('rx-medicine-0').boundingBox();
            expect(medicine!.width).toBeGreaterThanOrEqual(150);
        }
        // Saved as typed, so the app can close without asking.
        await page.getByRole('button', { name: 'Save Progress' }).click();
        await expect(page.getByTestId('consult-save-status')).toContainText('Saved at', { timeout: 15000 });
    });
});
