import { defineConfig, devices } from '@playwright/test';

/**
 * The sealed records page in real browsers and the desktop app. Run
 * `npm run build:sealed` and `npm run build:main` first, with
 * NALAMDESK_RELAY_URL and NALAMDESK_BOOKING_API_URL both http://localhost:3917,
 * where the tests put a made-up NalamDesk Cloud.
 */
export default defineConfig({
    testDir: './e2e-sealed',
    timeout: 120_000,
    // A cold browser on a shared runner compiles SQLite before the first open.
    expect: { timeout: 30_000 },
    workers: 1,
    reporter: 'list',
    projects: [
        // PLAYWRIGHT_CHROMIUM points at a browser already on the machine.
        // The desktop app, which needs a display and a built dist/main.
        { name: 'desktop', testMatch: 'desktop.spec.ts' },
        // The whole browser: the smaller one Playwright takes for headless runs blocks all notifications.
        { name: 'chromium', testIgnore: 'desktop.spec.ts', use: { ...devices['Desktop Chrome'], channel: 'chromium', launchOptions: { executablePath: process.env['PLAYWRIGHT_CHROMIUM'] || undefined } } },
        { name: 'firefox', testIgnore: 'desktop.spec.ts', use: { ...devices['Desktop Firefox'] } },
        { name: 'webkit', testIgnore: 'desktop.spec.ts', use: { ...devices['Desktop Safari'] } }
    ]
});
