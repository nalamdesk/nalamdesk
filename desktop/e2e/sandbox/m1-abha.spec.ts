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
 * To run one row, keep the two setup tests: -g "sign-in|M1 setup|A12"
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
/** Admin password of the local dev sandbox DB only; see the login test. */
const DEV_SANDBOX_PASSWORD = 'adminadmin';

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

    /** Opens the test patient from the list, in the Grid view (the list remembers Cards). */
    async function openPatient() {
        await w.evaluate(() => { location.hash = '#/patients'; });
        // A narrow window shows the list as cards; the grid opens a patient.
        const grid = w.getByRole('group', { name: 'Patients view' }).getByRole('button', { name: 'Grid' });
        await expect(w.getByRole('heading', { name: 'Patients' })).toBeVisible();
        if (await grid.isVisible()) await grid.click();
        await w.locator(`.ag-row:has-text("${PATIENT}")`).first().click();
    }

    /** The profile button reads "Manage" once the patient has a health ID. */
    const openHealthId = () => w.getByRole('button', { name: /^(Link Health ID|Manage)$/ }).first().click();

    /** The card image ABDM sent must show; an error instead fails at once. */
    async function expectCardImage(step: string) {
        const image = dialog().locator('img[alt="Health ID card"]');
        const error = dialog().locator('p.bg-red-100');
        await expect(image.or(error), 'the card image ABDM sent is shown').toBeVisible({ timeout: 60_000 });
        if (await error.isVisible()) await failAfterInspect(step, await error.innerText());
    }

    /** The chart's Identifiers list shows the linked health ID and number. */
    async function expectIdentifiers() {
        for (const system of ['abha-address', 'abha-number']) {
            await expect(w.locator('span.uppercase', { hasText: new RegExp(`^\\s*${system}\\s*$`) }).first(),
                `${system} is listed under Identifiers`).toBeVisible({ timeout: 30_000 });
        }
    }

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

    test('sign-in (automatic on the dev sandbox, else typed by the person)', async () => {
        // Logged in once the app leaves the login (and any password-change) screen.
        const atLogin = () => w.evaluate(() => /^#\/(login|setup|change-password|recover)/.test(location.hash) || location.hash === '' || location.hash === '#/');
        // The admin password of the local dev sandbox database only (the
        // NalamDesk-Dev data folder on a developer's machine), never a real
        // clinic's. NALAMDESK_SANDBOX_PASSWORD overrides it. Typed into the
        // form, never logged.
        const password = process.env['NALAMDESK_SANDBOX_PASSWORD'] || DEV_SANDBOX_PASSWORD;
        if (password && await atLogin()) {
            const form = w.locator('form:has(input[type="password"])');
            await expect(form).toBeVisible({ timeout: 60_000 });
            await form.locator('input[name="username"]').fill('admin');
            await form.locator('input[type="password"]').fill(password);
            await form.locator('button[type="submit"]').click();
            await expect.poll(atLogin, { timeout: 60_000, intervals: [500] }).toBe(false)
                .catch(() => say('automatic login did not get through; log in by hand.'));
        }
        if (await atLogin()) {
            say('WAITING: log in to the NalamDesk window (admin and your password).');
            await expect.poll(atLogin, { timeout: HUMAN_MS, intervals: [1000] }).toBe(false);
        }
        say('logged in');
    });

    test('M1 setup: paired, mock gateway off, relay reaches ABDM', async () => {
        const config = await w.evaluate(() => (window as any).electron.db.abdmGetConfig());
        expect(config.forced_mock, 'the mock gateway must be off').toBe(false);
        // Right after login the app makes several relay calls at once, and the
        // sandbox relay allows only a few in flight (HTTP 429 beyond that).
        let result: any;
        for (let attempt = 1; attempt <= 3; attempt++) {
            await new Promise((r) => setTimeout(r, attempt === 1 ? 5_000 : 10_000));
            result = await w.evaluate(() => (window as any).electron.db.abdmTestConnectivity());
            if (result?.ok || !/HTTP 429/.test(String(result?.detail || result?.error || ''))) break;
            say(`connectivity attempt ${attempt}: HTTP 429, retrying`);
        }
        say(`connectivity: ok=${result?.ok} mode=${result?.mode}`);
        expect(result?.ok, `connectivity failed: ${result?.detail || result?.error || ''}`).toBe(true);
        expect(result?.mode).not.toBe('mock');
    });

    test('A3: create an ABHA with an Aadhaar OTP', async () => {
        await openPatient();
        await openHealthId();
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
        await expectCardImage('A3 card');
        say('PASS A3: ABHA created and the card is shown');

        await dialog().locator('button:has-text("Link to Patient")').click();
        const linked = await expect(dialog()).toHaveCount(0, { timeout: 30_000 }).then(() => true, () => false);
        if (!linked) await failAfterInspect('A3 link', await error.innerText().catch(() => 'the dialog did not close'));
        await expectIdentifiers();
        say('PASS A3: linked, and listed under Identifiers');
    });
    test('A12: link an existing ABHA by address', async () => {
        await openPatient();
        await openHealthId();
        const error = dialog().locator('p.bg-red-100');

        // Step 1: the person types the ABHA address and presses Verify (search).
        say('WAITING: type the ABHA address in the dialog and press Verify.');
        const found = dialog().locator('div.bg-green-50');
        const miss = dialog().locator('p.bg-amber-50');
        await expect(found.or(miss).or(error)).toBeVisible({ timeout: HUMAN_MS });
        if (await error.isVisible()) await failAfterInspect('A12 search', await error.innerText());
        if (await miss.isVisible()) await failAfterInspect('A12 search', 'ABDM found no health ID with that address.');
        await expect(dialog().locator('text=Mock gateway')).toHaveCount(0);
        say('PASS A12 step 1: ABDM found the address (not the mock gateway)');

        // Step 2: ask ABDM for a login code to the ABHA's mobile.
        await found.locator('button:has-text("Verify with login code instead")').click();
        const otpInput = dialog().locator('input[placeholder="Enter the code sent to the patient"]');
        await expect(otpInput.or(error)).toBeVisible({ timeout: 60_000 });
        if (await error.isVisible()) await failAfterInspect('A12 login code', await error.innerText());
        say('PASS A12 step 2: ABDM sent a login code');

        // Step 3: the person types the code and presses Verify & Continue.
        say('WAITING: type the code and press Verify & Continue.');
        const card = dialog().locator('text=Health ID Card');
        await expect(card.or(error)).toBeVisible({ timeout: HUMAN_MS });
        if (await error.isVisible()) await failAfterInspect('A12 verify', await error.innerText());
        const address = await dialog().locator('p.font-mono.text-blue-700').innerText();
        expect(address.trim().length, 'an ABHA address is shown').toBeGreaterThan(3);
        await expectCardImage('A12 card');
        say('PASS A12 step 3: login code accepted and the card is shown');

        // Step 4: link it to the test patient.
        const linkButton = dialog().locator('button:has-text("Link to Patient")');
        if (await linkButton.isVisible()) {
            await linkButton.click();
            await expect(dialog().or(error)).toHaveCount(0, { timeout: 30_000 }).catch(async () => {
                if (await error.isVisible()) await failAfterInspect('A12 link', await error.innerText());
            });
        }
        await expectIdentifiers();
        say('PASS A12: health ID linked to the patient and listed under Identifiers');
    });
});
