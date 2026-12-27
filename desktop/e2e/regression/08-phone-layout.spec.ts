/**
 * Page headers, toolbars and forms fit a phone and are easy to tap, in every
 * interface language: nothing runs past the edge, no control under 44px.
 */
import { test, expect } from '@playwright/test';
import { ADMIN_PASSWORD, STAFF_PASSWORD, launchApp, loginViaUI, logout, provisionRoleUsers, type RegressionApp } from './helpers';

let ctx: RegressionApp;

/** Visible controls outside AG Grid that stick out sideways or are too short. */
async function problems(root = 'app-root'): Promise<string[]> {
    return ctx.window.evaluate((selector: string) => {
        const found: string[] = [];
        for (const el of Array.from(document.querySelector(selector)!.querySelectorAll<HTMLElement>(
            'button, select, textarea, input, a.btn, [role=tab], [role=menuitem]'))) {
            const type = el.getAttribute('type');
            if (el.closest('.ag-root-wrapper, .drawer-side') || type === 'hidden') continue;
            const style = getComputedStyle(el);
            const box = el.getBoundingClientRect();
            if (!box.width || !box.height || style.visibility === 'hidden' || el.closest('.hidden')) continue;
            const name = `${el.tagName.toLowerCase()} "${(el.innerText || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.id || '').trim().slice(0, 30)}"`;
            if (box.right > window.innerWidth + 1 || box.left < -1) found.push(`${name} overflows (${Math.round(box.left)}..${Math.round(box.right)})`);
            // Layout height: a button that has just appeared is still scaled by
            // DaisyUI's pop animation, which getBoundingClientRect includes.
            if (type !== 'checkbox' && type !== 'radio' && el.offsetHeight < 44) found.push(`${name} is ${el.offsetHeight}px tall`);
        }
        // A dialog that scrolls sideways is hiding something.
        for (const box of Array.from(document.querySelectorAll<HTMLElement>(`${selector} .overflow-y-auto`))) {
            if (box.offsetParent !== null && box.scrollWidth > box.clientWidth + 1) found.push(`scrolls sideways by ${box.scrollWidth - box.clientWidth}px`);
        }
        return found;
    }, root);
}

async function open(hash: string) {
    await ctx.window.evaluate((h: string) => { location.hash = h; }, hash);
    await ctx.window.waitForTimeout(700);
}

test.describe('Phone layout', () => {
    test.beforeAll(async () => {
        ctx = await launchApp();
        await loginViaUI(ctx.window, 'admin', ADMIN_PASSWORD);
        await provisionRoleUsers(ctx.window);
        await ctx.window.evaluate(async () => {
            const api = (window as any).electron.db;
            const saved = await api.savePatient({ name: 'Venkatanarasimharajuvaripeta Subramaniam', age: 40, gender: 'Female', mobile: '9000000002' });
            await api.addToQueue({ patientId: saved.id ?? saved.lastInsertRowid, urgency: 'urgent', priority: 3 });
        });
    });

    test.afterAll(async () => { await ctx?.app.close(); });

    for (const language of ['en', 'ta', 'hi']) {
        test(`pages and dialogs fit 360px and 390px (${language})`, async () => {
            const page = ctx.window;
            await logout(page);
            await page.evaluate((lang: string) => localStorage.setItem('nd.language', lang), language);
            await page.reload();
            await loginViaUI(page, 'admin', ADMIN_PASSWORD);
            const found: string[] = [];
            const check = async (label: string, root?: string) => {
                found.push(...(await problems(root)).map((p) => `${label}: ${p}`));
            };
            for (const width of [360, 390]) {
                await page.setViewportSize({ width, height: width === 360 ? 640 : 844 });
                await open('#/patients');
                await check(`patients ${width}`);
                await page.locator('app-patient-list button.bg-blue-600').first().click();
                await expect(page.locator('#pf-name')).toBeFocused();
                await check(`registration ${width}`, '[role=dialog]');
                await page.locator('[role=dialog] button[aria-label="Close"]').click();
                await open('#/dashboard');
                await check(`home ${width}`, 'app-home-phone');
                await open('#/patients/1');
                await check(`chart header ${width}`, 'app-patient-chart-phone header > div');
                for (const tab of ['visits', 'medicines', 'bookings', 'details', 'summary']) {
                    await page.getByTestId(`phone-tab-${tab}`).click();
                    await expect(page.getByTestId(`phone-tab-${tab}`)).toHaveAttribute('aria-selected', 'true');
                }
                await page.getByTestId('phone-tab-details').click();
                await page.getByTestId('phone-link-abha').click();
                const abha = page.getByRole('dialog', { name: 'Link health ID' });
                await check(`health ID ${width}`, '[data-testid=abha-panel]');
                await abha.getByTestId('abha-create-open').click();
                await check(`health ID consent ${width}`, '[data-testid=abha-panel]');
                await expect(abha.getByRole('button', { name: 'Continue' })).toBeInViewport();
                await abha.getByRole('button', { name: 'Close' }).click();
                await expect(abha).toHaveCount(0);
                await open('#/queue');
                await check(`queue ${width}`, 'app-queue');
                await page.getByTestId('phone-next-patient').locator('button').first().click();
                await check(`queue actions ${width}`, '[data-testid=phone-queue-sheet]');
                await page.getByTestId('phone-sheet-vitals').click();
                await check(`vitals ${width}`, 'app-vitals-form');
                await page.locator('app-vitals-form button[aria-label="Close"]').click();
                await open('#/visits');
                await check(`visits ${width}`, 'app-visit-list');
                await open('#/appointments');
                await check(`appointments ${width}`, 'app-appointments');
                await open('#/more');
                await check(`more ${width}`, 'app-more [data-testid=more-pages] ~ div');
                await open('#/settings');
                await page.locator('app-settings button.md\\:hidden, app-settings .md\\:hidden button').first().click();
                await page.locator('app-settings button:has(span:text-is("Users"))').click();
                await check(`settings users ${width}`, 'app-settings');
            }
            await page.setViewportSize({ width: 1440, height: 900 });
            expect(found).toEqual([]);
        });
    }

    test('the bottom bar reaches the main pages with one tap', async () => {
        const page = ctx.window;
        await logout(page);
        await page.evaluate(() => localStorage.setItem('nd.language', 'en'));
        await page.reload();
        await loginViaUI(page, 'admin', ADMIN_PASSWORD);
        await page.setViewportSize({ width: 360, height: 640 });
        for (const [tab, hash] of [['queue', '#/queue'], ['patients', '#/patients'], ['appointments', '#/appointments'], ['dashboard', '#/dashboard']]) {
            await page.getByTestId(`tab-${tab}`).click();
            await expect(page).toHaveURL(new RegExp(`${hash}$`));
            await expect(page.getByTestId(`tab-${tab}`)).toHaveAttribute('aria-current', 'page');
        }
        // More is a page of everything else, so the header needs no menu button.
        await page.getByTestId('tab-more').click();
        await expect(page).toHaveURL(/#\/more$/);
        await expect(page.getByTestId('tab-more')).toHaveAttribute('aria-current', 'page');
        await page.getByTestId('more-pages').locator('a[href$="/visits"]').click();
        await expect(page).toHaveURL(/#\/visits$/);
        await expect(page.getByLabel('open sidebar')).toBeHidden();

        await page.setViewportSize({ width: 1440, height: 900 });
        await expect(page.getByTestId('tab-queue')).toBeHidden();
    });

    test('a receptionist can register a walk-in at 360x640', async () => {
        const page = ctx.window;
        await logout(page);
        await page.evaluate(() => localStorage.setItem('nd.language', 'en'));
        await page.reload();
        await loginViaUI(page, 'reg_reception', STAFF_PASSWORD);
        await page.setViewportSize({ width: 360, height: 640 });
        await open('#/patients');
        await page.getByTestId('phone-add-patient').click();
        await page.locator('#pf-name').fill('Walk In');
        await page.locator('#pf-mobile').fill('9000000003');
        await page.locator('#pf-age').fill('33');
        await page.locator('#pf-gender').selectOption('Male');
        for (const action of ['Save & Add to Queue', 'Save only', 'Cancel']) {
            await expect(page.getByRole('button', { name: action })).toBeInViewport({ ratio: 1 });
        }
        await page.getByRole('button', { name: 'Save & Add to Queue' }).click();
        await expect(page.locator('#pf-name')).toBeHidden({ timeout: 15000 });

        // Archive is in the chart's More menu; the reason is still asked.
        await page.getByTestId('phone-patient-row').first().locator('button').first().click();
        await page.getByTestId('phone-chart-more').click();
        await page.getByRole('button', { name: 'Archive chart' }).click();
        const reason = page.locator('app-reason-dialog').filter({ hasText: 'Archive' });
        await expect(reason.getByRole('button', { name: 'Cancel' })).toBeVisible();
        await reason.getByRole('button', { name: 'Cancel' }).click();

        // The desktop app never offers to install itself, even at a phone's width.
        await page.getByTestId('tab-more').click();
        await expect(page.getByRole('button', { name: 'Take a product tour' })).toBeVisible();
        await expect(page.getByTestId('install-menu')).toHaveCount(0);
        await page.setViewportSize({ width: 1440, height: 900 });
    });
});
