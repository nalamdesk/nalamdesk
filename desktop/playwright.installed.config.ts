import { defineConfig } from '@playwright/test';

/** Temporary: the desktop sealed tests against an installed test build. */
export default defineConfig({
    testDir: './e2e-sealed',
    testMatch: 'installed.spec.ts',
    timeout: 180_000,
    expect: { timeout: 45_000 },
    workers: 1,
    reporter: 'list'
});
