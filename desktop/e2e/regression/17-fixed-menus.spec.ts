/**
 * The side menus and the top bar stay in place on every signed-in page: only
 * the page's own content scrolls, and all of it can still be reached.
 */
import { test, expect } from '@playwright/test';
import { ADMIN_PASSWORD, gotoHash, launchApp, loginViaUI, type RegressionApp } from './helpers';

let ctx: RegressionApp;
test.beforeAll(async () => {
    ctx = await launchApp();
    await loginViaUI(ctx.window, 'admin', ADMIN_PASSWORD);
    await ctx.window.evaluate(async () => {
        const api = (window as any).electron.db;
        for (let i = 0; i < 14; i++) {
            const s = await api.savePatient({ name: 'Shell Patient ' + i, age: 40, gender: 'Female', mobile: '90000001' + (10 + i) });
            await api.addToQueue({ patientId: s.id ?? s.lastInsertRowid, priority: 1 });
        }
    });
});
test.afterAll(async () => { await ctx?.close(); });

/** Scrolls everything that can scroll to its end, then reports what moved or stayed out of reach. */
async function probe() {
    return ctx.window.evaluate(() => {
        const main = document.querySelector('.drawer-content > main') as HTMLElement;
        const scrollers = [...main.querySelectorAll<HTMLElement>('*')].filter((e) => {
            const s = getComputedStyle(e);
            return /(auto|scroll)/.test(s.overflowY) && e.scrollHeight > e.clientHeight + 1 && e.clientHeight > 0 && !e.closest('.ag-root-wrapper');
        });
        scrollers.forEach((e) => (e.scrollTop = e.scrollHeight));
        window.scrollTo(0, 99999);
        const bottom = Math.min(main.getBoundingClientRect().bottom, innerHeight);
        // Visible content below the screen that no scroller can bring up.
        const lost = [...main.querySelectorAll<HTMLElement>('button, input, select, textarea, label, a, h2, h3, p, li, td, th, canvas, .ag-paging-panel')].filter((e) => {
            const r = e.getBoundingClientRect();
            if (!r.width || !r.height || r.bottom <= bottom + 1) return false;
            for (let p = e.parentElement; p && p !== main; p = p.parentElement) {
                const s = getComputedStyle(p);
                if (s.position === 'fixed') return false;
                // A scroller only helps if it ends on screen itself.
                if (/(auto|scroll)/.test(s.overflowY) && p.scrollHeight > p.clientHeight + 1 && p.getBoundingClientRect().bottom <= bottom + 1) return false;
            }
            return true;
        }).map((e) => `${e.tagName} ${e.innerText.trim().slice(0, 30)} ${Math.round(e.getBoundingClientRect().bottom)}>${bottom}`);
        const barTop = document.querySelector('.drawer-content > .navbar')!.getBoundingClientRect().top;
        const menu = document.querySelector('.drawer-side')!.getBoundingClientRect();
        const menuMoved = innerWidth >= 1024 && (menu.top !== 0 || menu.bottom > innerHeight + 1);
        return { barTop, menuMoved, docScroll: document.scrollingElement!.scrollHeight - innerHeight, windowY: scrollY, lost: lost.slice(0, 5), scrollers: scrollers.length };
    });
}

for (const [w, h] of [[1280, 600], [390, 640]]) {
    test(`menus stay put at ${w}x${h}`, async () => {
        const page = ctx.window;
        await page.setViewportSize({ width: w, height: h });
        const bad: string[] = [];
        const check = async (name: string) => {
            await page.waitForTimeout(600);
            const r = await probe();
            if (r.docScroll > 0 || r.windowY > 0 || r.barTop !== 0 || r.menuMoved || r.lost.length) bad.push(`${name} ${JSON.stringify(r)}`);
        };
        for (const route of ['dashboard', 'queue', 'queue-history', 'online-booking', 'appointments', 'follow-ups', 'pharmacy', 'patients', 'patients/1', 'visits', 'payments', 'reports', 'settings', 'profile']) {
            await gotoHash(page, '#/' + route);
            await check(route.replace('/', '-'));
        }
        await gotoHash(page, '#/settings');
        for (const tab of ['Users', 'Facilities', 'Security', 'Data & Backup', 'Audit Logs', 'Catalogs', 'ABDM', 'General']) {
            if (w < 768) await page.locator('app-settings .md\\:hidden button').first().click();
            await page.locator('app-settings nav button', { hasText: tab }).click();
            await check('settings-' + tab.replace(/\W+/g, ''));
        }
        expect(bad).toEqual([]);
    });
}
