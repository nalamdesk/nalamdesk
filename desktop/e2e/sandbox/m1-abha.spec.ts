/**
 * M1 ABHA rows against the real ABDM sandbox, through the NalamDesk relay.
 *
 * Manual and local only: skipped unless ABDM_SANDBOX=1, so CI never runs it.
 * It opens the paired dev install (the "NalamDesk Dev" data folder, not a
 * test database), so the dev app must be stopped first. A person sits at the
 * headed window and types everything secret: the login password, the
 * Aadhaar number, the mobile number and the OTP. This spec never reads, logs
 * or asserts on those values, nor on the ABHA number, address or name it gets
 * back; it checks structure only.
 *
 *   ABDM_SANDBOX=1 NALAMDESK_RELAY_URL=https://abdm-sandbox.<zone> \
 *     npx playwright test e2e/sandbox/m1-abha.spec.ts --headed --reporter=list --trace off
 *
 * ABHA_PATIENT names the test patient (default "ABHA Test One").
 */
import { _electron as electron, expect, test } from '@playwright/test';
import { readFileSync } from 'fs';
import { join } from 'path';

const SANDBOX = process.env['ABDM_SANDBOX'] === '1';
const PATIENT = process.env['ABHA_PATIENT'] || 'ABHA Test One';
/** How long to wait for the person at the window to type something. */
const HUMAN_MS = 10 * 60_000;

/** How long the window stays open after a failure, for a look at it. */
const INSPECT_MS = Number(process.env['ABHA_INSPECT_MS'] || 3 * 60_000);

/**
 * Fails the step with the dialog's message, but first leaves the window open
 * for INSPECT_MS so the person can see it: closing at once hid the ABDM
 * error. The message shown is the app's, which never carries ID numbers.
 */
async function failAfterInspect(step: string, message: string): Promise<never> {
    say(`FAIL ${step}: ${message}`);
    say(`The window stays open for ${Math.round(INSPECT_MS / 1000)} s so you can look at it.`);
    await new Promise((r) => setTimeout(r, INSPECT_MS));
    throw new Error(`${step} failed: ${message}`);
}

const say = (line: string) => console.log(`[m1-abha ${new Date().toISOString().slice(11, 19)}] ${line}`);

test.describe.serial('M1 ABHA on the ABDM sandbox (manual)', () => {
    test.skip(!SANDBOX, 'Set ABDM_SANDBOX=1 to run against the real ABDM sandbox.');
    test.setTimeout(HUMAN_MS * 3);

    let app: any;
    let w: any;
    const dialog = () => w.locator('[role="dialog"][aria-label="Link health ID"]');

    test.beforeAll(async () => {
        if (!process.env['NALAMDESK_RELAY_URL']) throw new Error('Set NALAMDESK_RELAY_URL to the sandbox bridge.');
        // Launched like `npm run dev` (scripts/run-electron.js): the same
        // entry file and no NODE_ENV, so it opens the paired dev install.
        // NODE_ENV=test would open nalamdesk-test.db, which is not paired.
        const env: Record<string, string> = {};
        for (const [key, value] of Object.entries(process.env)) {
            if (value !== undefined && key !== 'NODE_ENV' && key !== 'ELECTRON_RUN_AS_NODE') env[key] = value;
        }
        // executablePath skips Playwright's Electron loader, which adds
        // Chromium's --use-mock-keychain: under it safeStorage cannot unseal
        // the vault key that the real keychain holds, and login fails with
        // the generic "Sign-in failed".
        app = await electron.launch({
            executablePath: require('electron') as unknown as string,
            args: [join(__dirname, '../../dist/main/entry.js')],
            env
        });
        // Main-process errors (vault unlock, relay) go to the run log; request
        // bodies and credentials are never logged by main.
        const proc = app.process();
        const relay = (chunk: Buffer) => {
            for (const line of chunk.toString().split('\n')) {
                if (/error|fail|unlock|security|keychain|safestorage|\[dev\]/i.test(line) && !/autofill/i.test(line)) say(`main: ${line.slice(0, 300)}`);
            }
        };
        proc?.stdout?.on('data', relay);
        proc?.stderr?.on('data', relay);
        w = await app.firstWindow({ timeout: 60_000 });
        if (w.url().startsWith('devtools://')) {
            for (let i = 0; i < 60 && w.url().startsWith('devtools://'); i++) {
                const other = app.windows().find((p: any) => !p.url().startsWith('devtools://'));
                if (other) w = other; else await new Promise((r) => setTimeout(r, 500));
            }
        }
        await w.waitForLoadState('domcontentloaded');

        // The vault key is sealed with the OS keychain (safeStorage). If this
        // launch cannot unseal it, login fails with the generic message, so
        // say so up front. Reports only booleans and names, never the key.
        const userData = await app.evaluate(({ app: electronApp }: any) => electronApp.getPath('userData'));
        let sealed = '';
        try {
            sealed = JSON.parse(readFileSync(join(userData, 'security.json'), 'utf8')).device.protectedPayload;
        } catch { /* reported below as no sealed key */ }
        const keychain = await app.evaluate(({ app: electronApp, safeStorage }: any, payload: string) => {
            const out: any = { name: electronApp.getName(), available: safeStorage.isEncryptionAvailable() };
            if (!payload) return { ...out, unseal: 'no sealed key' };
            try {
                safeStorage.decryptString(Buffer.from(payload, 'base64'));
                return { ...out, unseal: 'ok' };
            } catch (e: any) {
                return { ...out, unseal: `failed: ${String(e?.message || e).slice(0, 120)}` };
            }
        }, sealed);
        keychain.userData = userData.split('/').pop();
        say(`keychain check: ${JSON.stringify(keychain)}`);
    });

    test.afterAll(async () => {
        await app?.close().catch(() => undefined);
    });

    test('login (typed by the person at the window)', async () => {
        // Logged in once the app leaves the login (and any password-change) screen.
        const atLogin = () => w.evaluate(() => /^#\/(login|setup|change-password|recover)/.test(location.hash) || location.hash === '' || location.hash === '#/');
        if (await atLogin()) {
            say('WAITING: log in to the NalamDesk window (admin and your password).');
            await expect.poll(atLogin, { timeout: HUMAN_MS, intervals: [1000] }).toBe(false);
        }
        say('logged in');
    });

    test('M1 setup: paired, mock gateway off, relay reaches ABDM', async () => {
        const config = await w.evaluate(() => (window as any).electron.db.abdmGetConfig());
        expect(config.forced_mock, 'the mock gateway must be off').toBe(false);
        const result = await w.evaluate(() => (window as any).electron.db.abdmTestConnectivity());
        say(`connectivity: ok=${result?.ok} mode=${result?.mode}`);
        expect(result?.ok, `connectivity failed: ${result?.detail || result?.error || ''}`).toBe(true);
        expect(result?.mode).not.toBe('mock');
    });

    test('A3: ABHA enrolment by Aadhaar OTP', async () => {
        await w.evaluate(() => { location.hash = '#/patients'; });
        await w.locator(`.ag-row:has-text("${PATIENT}")`).first().click();
        await w.locator('button:has-text("Link Health ID")').first().click();
        await dialog().locator('button:has-text("New ID instead")').click();

        // A16: every consent box visible and tickable; greyed declarations stay as they are.
        const boxes = dialog().locator('[data-testid="abha-consent"] input[type="checkbox"]');
        await expect(boxes.first()).toBeVisible();
        const count = await boxes.count();
        for (let i = 0; i < count; i++) {
            const box = boxes.nth(i);
            if (await box.isEnabled()) await box.check();
        }
        say(`ticked the consents (${count} boxes)`);
        await expect(dialog().locator('[data-testid="abha-missing"]')).not.toContainText('Tick');

        // A3 part 1: the person types the Aadhaar and mobile and presses Send Code.
        say('WAITING: type the Aadhaar number and mobile in the dialog, then press Send Code.');
        const otpInput = dialog().locator('input[placeholder="Enter the code sent to the patient"]');
        const error = dialog().locator('p.bg-red-100');
        await expect(otpInput.or(error)).toBeVisible({ timeout: HUMAN_MS });
        if (await error.isVisible()) await failAfterInspect('A3 Send Code', await error.innerText());
        await expect(dialog().locator('text=Mock gateway')).toHaveCount(0);
        say('PASS A3 step 1: code requested from ABDM (OTP step shown, not the mock gateway)');

        // A3 part 2: the person types the OTP and presses Verify & Create ID.
        say('WAITING: type the OTP and press Verify & Create ID.');
        const card = dialog().locator('text=Health ID Card');
        const verify = dialog().locator('button:has-text("Verify")');
        // Settles on the card, an error, or (after a verify finished) the OTP
        // step again with nothing to show: the known no-address gap.
        let sawVerifying = false;
        let outcome = '';
        for (const deadline = Date.now() + HUMAN_MS; Date.now() < deadline && !outcome;) {
            if (await card.isVisible()) outcome = 'card';
            else if (await error.isVisible()) outcome = 'error';
            else if (/Verifying/.test(await verify.innerText().catch(() => ''))) sawVerifying = true;
            else if (sawVerifying) outcome = 'nothing';
            if (!outcome) await new Promise((r) => setTimeout(r, 200));
        }
        if (outcome === 'error') await failAfterInspect('A3 Verify', await error.innerText());
        if (outcome === 'nothing') {
            await failAfterInspect('A3 Verify', 'no card was shown: ABDM returned no ABHA address (known gap: ABHA number without address).');
        }
        expect(outcome, 'timed out waiting for the OTP to be verified').toBe('card');
        const address = await dialog().locator('p.font-mono.text-blue-700').innerText();
        expect(address.trim().length, 'an ABHA address is shown').toBeGreaterThan(3);
        say('PASS A3: ABHA created and the card is shown');
    });
});
