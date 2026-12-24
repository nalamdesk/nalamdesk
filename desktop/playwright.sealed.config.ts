import { defineConfig, devices } from '@playwright/test';

/** The sealed records page in real browsers. Run `npm run build:sealed` first. */
export default defineConfig({
    testDir: './e2e-sealed',
    timeout: 120_000,
    // A cold browser on a shared runner compiles SQLite before the first open.
    expect: { timeout: 30_000 },
    workers: 1,
    reporter: 'list',
    projects: [
        // PLAYWRIGHT_CHROMIUM points at a browser already on the machine.
        { name: 'chromium', use: { ...devices['Desktop Chrome'], launchOptions: { executablePath: process.env['PLAYWRIGHT_CHROMIUM'] || undefined } } },
        { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
        { name: 'webkit', use: { ...devices['Desktop Safari'] } }
    ]
});
