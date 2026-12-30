
import { defineConfig } from '@playwright/test';

export default defineConfig({
    testDir: './e2e',
    // Needs packaged builds; run with playwright.packaged.config.ts.
    testIgnore: '**/packaged/**',
    // Cold CI runners (fontconfig/shader caches, keyring init) need a larger
    // first-launch budget; local runs keep the tighter default.
    timeout: process.env['CI'] ? 120000 : 60000,
    retries: 0,
    workers: 1,
    reporter: 'html',
    globalSetup: './e2e/regression/global-setup.ts',
    webServer: {
        // src/styles.css is compiled from the screens' Tailwind classes, and the committed copy
        // can be behind them: build it first, or the tests see a layout nobody ships.
        command: 'npm run build:css && npx ng serve --host 127.0.0.1 --port 4200 --open=false',
        url: 'http://127.0.0.1:4200',
        reuseExistingServer: true,
        timeout: 240000,
    },
    use: {
        trace: 'on',
        baseURL: 'http://localhost:4200',
    },
});
