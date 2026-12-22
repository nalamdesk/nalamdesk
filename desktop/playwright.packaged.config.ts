import { defineConfig } from '@playwright/test';

// The packaged app against a packaged NalamDesk Server (e2e/packaged/).
// Needs both built first: see e2e/packaged/README.md.
export default defineConfig({
    testDir: './e2e/packaged',
    timeout: 180000,
    retries: 0,
    workers: 1,
    reporter: 'list',
});
