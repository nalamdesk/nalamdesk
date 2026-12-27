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
                await open('#/patients/1');
                await check(`chart header ${width}`, 'app-patient-details > div > div:first-child');
                await open('#/queue');
                await check(`queue ${width}`, 'app-queue');
                await page.locator('app-queue button[aria-label^="More actions"]:visible').first().click();
                await page.getByRole('menuitem').nth(1).click();
                await check(`vitals ${width}`, 'app-vitals-form');
                await page.locator('app-vitals-form button[aria-label="Close"]').click();
                await open('#/visits');
                await check(`visits ${width}`, 'app-visit-list');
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
        // More opens the full menu, which the header no longer needs a button for.
        await expect(page.getByLabel('open sidebar')).toBeHidden();
        await page.getByTestId('tab-more').click();
        await expect(page.getByTestId('tab-more')).toHaveAttribute('aria-expanded', 'true');
        await page.locator('.drawer-side a[href$="/visits"]').click();
        await expect(page).toHaveURL(/#\/visits$/);
        await expect(page.getByTestId('tab-more')).toHaveAttribute('aria-expanded', 'false');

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
        await page.getByRole('button', { name: '+ Add Patient' }).click();
        await page.locator('#pf-name').fill('Walk In');
        await page.locator('#pf-mobile').fill('9000000003');
        await page.locator('#pf-age').fill('33');
        await page.locator('#pf-gender').selectOption('Male');
        for (const action of ['Save & Add to Queue', 'Save only', 'Cancel']) {
            await expect(page.getByRole('button', { name: action })).toBeInViewport({ ratio: 1 });
        }
        await page.getByRole('button', { name: 'Save & Add to Queue' }).click();
        await expect(page.locator('#pf-name')).toBeHidden({ timeout: 15000 });

        // Archive moved off the card into its More menu; the reason is still asked.
        await page.getByTestId('patient-more').first().click();
        await page.locator('app-patient-list').getByRole('button', { name: 'Archive', exact: true }).click();
        await expect(page.locator('app-reason-dialog')).toContainText('Archive chart');
        await page.locator('app-reason-dialog').getByRole('button', { name: 'Cancel' }).click();

        // The desktop app never offers to install itself, even at a phone's width.
        await page.locator('.navbar .dropdown [role=button]').last().click();
        await expect(page.getByText('Take a product tour')).toBeVisible();
        await expect(page.getByTestId('install-menu')).toHaveCount(0);
        await page.setViewportSize({ width: 1440, height: 900 });
    });
});
