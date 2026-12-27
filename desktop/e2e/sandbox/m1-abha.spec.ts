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
 * Tests share one window and run in order. To run one row, keep the two setup tests: -g "sign-in|M1 setup|A12"
 *
 * ABHA_PATIENT names the test patient (default "ABHA Test One").
 */
import { _electron as electron, expect, test } from '@playwright/test';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'fs';
import { tmpdir } from 'os';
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

test.describe('M1 ABHA on the ABDM sandbox (manual)', () => {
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

    /** The profile button reads "Manage" once the patient has a health ID. Each step starts from the first screen. */
    const openHealthId = async () => {
        await w.getByRole('button', { name: /^(Link Health ID|Manage|Finish setup)$/ }).first().click();
        const startOver = dialog().getByRole('button', { name: 'Start over' });
        if (await startOver.isVisible()) await startOver.click();
    };

    /** Closing part way asks first. */
    const closeHealthId = async () => {
        await dialog().locator('button[aria-label="Close"]').click();
        const confirm = w.getByRole('button', { name: 'Close setup' });
        if (await confirm.waitFor({ timeout: 2_000 }).then(() => true, () => false)) await confirm.click();
        await expect(dialog()).toHaveCount(0);
    };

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

    /** The chart's value for one health ID system, or '' (never logged). */
    async function identifier(system: 'abha-address' | 'abha-number'): Promise<string> {
        const label = w.locator('span.uppercase', { hasText: new RegExp(`^\\s*${system}\\s*$`) }).first();
        if (!await label.waitFor({ timeout: 5_000 }).then(() => true, () => false)) return '';
        return (await label.locator('xpath=following-sibling::span[1]').innerText()).trim();
    }

    const codeInput = () => dialog().locator('input[placeholder="Enter the code sent to the patient"]');
    const failure = () => dialog().locator('p.bg-red-100');

    /** Enters a code that cannot be right and expects ABDM's refusal, no card. */
    async function expectWrongCodeRefused(step: string, button: string) {
        await codeInput().fill('000000');
        await dialog().locator(`button:has-text("${button}")`).click();
        await expect(failure(), 'an error is shown for a wrong code').toBeVisible({ timeout: 60_000 });
        say(`${step}: refused with: ${await failure().innerText()}`);
        await expect(dialog().locator('text=Health ID Card')).toHaveCount(0);
        await expect(codeInput(), 'the code can be typed again').toBeVisible();
        await codeInput().fill('');
    }

    /**
     * Waits for the person to get a code sent. ABDM's Aadhaar gateway comes and
     * goes (ABDM-1206), so an error is reported and the person may press Send
     * Code again; only running out of time fails the row.
     */
    async function waitForCodeStep(step: string) {
        let last = '';
        for (const deadline = Date.now() + HUMAN_MS; Date.now() < deadline;) {
            if (await codeInput().isVisible()) return;
            const message = await failure().isVisible() ? await failure().innerText().catch(() => '') : '';
            if (message && message !== last) say(`${step}: ${message} (press Send Code again when ready)`);
            last = message || last;
            await new Promise((r) => setTimeout(r, 500));
        }
        await failAfterInspect(step, last || 'no code was requested in time');
    }

    /** After the enrolment code: the card, the mobile step (A6), the address step (A9) or an error. */
    async function afterEnrolCode() {
        const card = dialog().locator('text=Health ID Card');
        const skip = dialog().getByRole('button', { name: 'Skip' });
        const address = dialog().locator('[data-testid="abha-new-address"]');
        await expect(card.or(skip).or(address).or(failure()).first()).toBeVisible({ timeout: HUMAN_MS });
        if (await failure().isVisible() && !await address.isVisible()) await failAfterInspect('enrolment verify', await failure().innerText());
        if (await skip.isVisible()) {
            say('PASS A6 (screen): a mobile not on the ABHA is offered for verification');
            say('WAITING: verify that mobile with its code, or press Skip.');
            await expect(address).toBeVisible({ timeout: HUMAN_MS });
        }
    }

    /** Leaves the address step, if shown, without changing the address. */
    async function keepCurrentAddress() {
        const keep = dialog().getByRole('button', { name: 'Keep current address' });
        if (await keep.isVisible()) await keep.click({ timeout: 60_000 });
    }

    async function signIn() {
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
        // Playwright starts a fresh window after a failed test, so every
        // window signs in here and one failure does not take the rest down.
        await signIn();
    });

    test.afterAll(async () => {
        await app?.close().catch(() => undefined);
    });

    test('sign-in (automatic on the dev sandbox, else typed by the person)', async () => {
        await signIn();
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
        const error = dialog().locator('p.bg-red-100');
        await waitForCodeStep('A3 Send Code');
        await expect(dialog().locator('text=Mock gateway')).toHaveCount(0);
        say('PASS A3 step 1: code requested from ABDM (OTP step shown, not the mock gateway)');

        // A3 part 2: the person types the OTP and presses Verify & Create ID.
        say('WAITING: type the OTP and press Verify & Create ID.');
        const card = dialog().locator('text=Health ID Card');
        await afterEnrolCode();
        await keepCurrentAddress();
        await expect(card.or(error).first()).toBeVisible({ timeout: 60_000 });
        if (await error.isVisible()) await failAfterInspect('A3 card', await error.innerText());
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
        const onChart = await (async () => {
            await dialog().locator('button[aria-label="Close"]').click();
            const value = await identifier('abha-address');
            await openHealthId();
            return value;
        })();
        if (onChart) {
            await dialog().locator('input[placeholder^="name@abdm"]').fill(onChart);
            await dialog().getByRole('button', { name: 'Verify', exact: true }).click();
        } else {
            say('WAITING: type the ABHA address in the dialog and press Verify.');
        }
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

    test('A4 login: a wrong code is refused (nobody types anything)', async () => {
        await openPatient();
        const address = await identifier('abha-address');
        test.skip(!address, 'Link an ABHA address to the test patient first (A12).');
        await openHealthId();
        await dialog().locator('input[placeholder^="name@abdm"]').fill(address);
        await dialog().getByRole('button', { name: 'Verify', exact: true }).click();
        await dialog().locator('button:has-text("Verify with login code instead")').click({ timeout: 60_000 });
        await expect(codeInput().or(failure())).toBeVisible({ timeout: 60_000 });
        if (await failure().isVisible()) await failAfterInspect('A4 login code', await failure().innerText());
        await expectWrongCodeRefused('A4 login', 'Verify & Continue');
        await closeHealthId();
        say('PASS A4 (login): a wrong code gives an error and no card');
    });

    test('A16: the consent is recorded with time and staff user (nobody types anything)', async () => {
        const rows: any[] = await w.evaluate(() => (window as any).electron.db.getAuditLogs(2000));
        const consent = rows.find((r) => r.action === 'ABHA_CONSENT');
        expect(consent, 'an ABHA_CONSENT audit entry exists (run A3 or A8 once)').toBeTruthy();
        expect(consent.timestamp).toBeTruthy();
        expect(consent.user_id).toBeTruthy();
        expect(String(consent.details)).toMatch(/consent v.+terms agreed.+explained by .+ \(user \d+\)/);
        say('PASS A16: consent recorded with time and staff user');
    });

    test('A11 and A15: verify by ABHA number, save the card (type one code)', async () => {
        await openPatient();
        const number = await identifier('abha-number');
        test.skip(!number, 'The chart has no ABHA number yet: run A12 first.');
        await openHealthId();
        await dialog().locator('input[placeholder^="name@abdm"]').fill(number);
        await dialog().getByRole('button', { name: 'Verify', exact: true }).click();
        await expect(codeInput().or(failure())).toBeVisible({ timeout: 60_000 });
        if (await failure().isVisible()) await failAfterInspect('A11 login code', await failure().innerText());
        say('WAITING: type the code sent to your phone and press Verify & Continue.');
        await expect(dialog().locator('text=Health ID Card').or(failure())).toBeVisible({ timeout: HUMAN_MS });
        if (await failure().isVisible()) await failAfterInspect('A11 verify', await failure().innerText());
        await expectCardImage('A11 card');
        say('PASS A11: verified by ABHA number with a mobile code');

        // The PDF holds personal details: written to a temp folder, checked, deleted.
        const dir = mkdtempSync(join(tmpdir(), 'abha-card-'));
        try {
            const file = join(dir, 'card.pdf');
            await app.evaluate(({ session }: any, target: string) => {
                session.defaultSession.once('will-download', (_e: any, item: any) => item.setSavePath(target));
            }, file);
            await dialog().locator('button:has-text("Save PDF")').click();
            await expect.poll(() => existsSync(file) ? statSync(file).size : 0, { timeout: 30_000 }).toBeGreaterThan(5_000);
            const pdf = readFileSync(file);
            expect(pdf.subarray(0, 4).toString()).toBe('%PDF');
            expect(pdf.includes('/Subtype /Image'), 'the card image is in the PDF').toBe(true);
            say('PASS A15: card saved as PDF with ABDM\'s card image');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test('A11 (Aadhaar): verify by ABHA number with an Aadhaar code (type one code)', async () => {
        await openPatient();
        const number = await identifier('abha-number');
        test.skip(!number, 'The chart has no ABHA number yet: run A12 first.');
        await openHealthId();
        await dialog().locator('input[placeholder^="name@abdm"]').fill(number);
        await dialog().locator('[data-testid="abha-code-via"]').getByLabel('Aadhaar-linked mobile').check();
        await dialog().getByRole('button', { name: 'Verify', exact: true }).click();
        await waitForCodeStep('A11 Aadhaar code');
        say('WAITING: type the code sent to your Aadhaar mobile and press Verify & Continue.');
        await expect(dialog().locator('text=Health ID Card').or(failure()).first()).toBeVisible({ timeout: HUMAN_MS });
        if (await failure().isVisible()) await failAfterInspect('A11 Aadhaar verify', await failure().innerText());
        await expectCardImage('A11 Aadhaar card');
        say('PASS A11: verified by ABHA number with an Aadhaar code');
    });

    test('A7: verify an email after an enrolment (Aadhaar code, then the email code)', async () => {
        await openPatient();
        await openHealthId();
        await dialog().locator('button:has-text("New ID instead")').click();
        const boxes = dialog().locator('[data-testid="abha-consent"] input[type="checkbox"]');
        await expect(boxes.first()).toBeVisible();
        for (let i = 0; i < await boxes.count(); i++) {
            if (await boxes.nth(i).isEnabled()) await boxes.nth(i).check();
        }
        say('WAITING: type the Aadhaar number and mobile, then press Send Code.');
        await waitForCodeStep('A7 Send Code');
        say('WAITING: type the code and press Verify & Create ID.');
        await afterEnrolCode();
        await keepCurrentAddress();
        await dialog().getByRole('button', { name: 'Verify an email (optional)' }).click({ timeout: 60_000 });
        say('WAITING: type your email, press Send Code, type the emailed code and press Verify Email.');
        const verified = dialog().getByText('Email verified:');
        // An error leaves the same screen for another try; only time runs out.
        await expect(verified, 'the email is verified (if ABDM sent a link and no code, say so)').toBeVisible({ timeout: HUMAN_MS });
        say('PASS A7: email verified');
    });

    test('A5: an expired code is refused (type it when asked, after 11 minutes)', async () => {
        await openPatient();
        const address = await identifier('abha-address');
        test.skip(!address, 'Link an ABHA address to the test patient first (A12).');
        await openHealthId();
        await dialog().locator('input[placeholder^="name@abdm"]').fill(address);
        await dialog().getByRole('button', { name: 'Verify', exact: true }).click();
        await dialog().locator('button:has-text("Verify with login code instead")').click({ timeout: 60_000 });
        await waitForCodeStep('A5 login code');
        say('A code was sent. Do not type it yet: waiting 11 minutes for it to expire.');
        await new Promise((r) => setTimeout(r, 11 * 60_000));
        say('WAITING: now type that code and press Verify & Continue.');
        await expect(dialog().locator('text=Health ID Card').or(failure()).first()).toBeVisible({ timeout: HUMAN_MS });
        expect(await failure().isVisible(), 'the old code is refused').toBe(true);
        say(`PASS A5: refused with: ${await failure().innerText()}`);
    });

    test('A13: find an ABHA by mobile, choose it, verify (type mobile and code)', async () => {
        await openPatient();
        await openHealthId();
        await dialog().locator('[data-testid="abha-find-open"]').click();
        say('WAITING: type your ABHA-linked mobile number and press Search.');
        const accounts = dialog().locator('[data-testid="abha-found"] input[type="radio"]');
        await expect(accounts.first().or(failure()).first()).toBeVisible({ timeout: HUMAN_MS });
        if (await failure().isVisible()) await failAfterInspect('A13 search', await failure().innerText());
        await expect(dialog().getByRole('button', { name: 'Send OTP' }), 'no silent pick').toHaveCount(0);
        say(`PASS A13 step 1: ${await accounts.count()} ABHA(s) listed, none preselected`);
        say('WAITING: choose your ABHA, press Send OTP, type the code and press Verify & Continue.');
        await expect(dialog().locator('text=Health ID Card').or(failure()).first()).toBeVisible({ timeout: HUMAN_MS });
        if (await failure().isVisible()) await failAfterInspect('A13 verify', await failure().innerText());
        await expectCardImage('A13 card');
        say('PASS A13: chosen ABHA verified by mobile code');
    });

    test('A4 and A8: wrong enrolment code, then an Aadhaar that already has an ABHA', async () => {
        const countPatients = () => w.evaluate(async (name: string) => (await (window as any).electron.db.getPatients(name)).length, PATIENT);
        await openPatient();
        const before = { patients: await countPatients(), number: await identifier('abha-number') };
        await openHealthId();
        await dialog().locator('button:has-text("New ID instead")').click();
        const boxes = dialog().locator('[data-testid="abha-consent"] input[type="checkbox"]');
        await expect(boxes.first()).toBeVisible();
        for (let i = 0; i < await boxes.count(); i++) {
            if (await boxes.nth(i).isEnabled()) await boxes.nth(i).check();
        }
        say('WAITING: type the Aadhaar number and mobile, press Send Code, and do not type the code yet.');
        await waitForCodeStep('A4 Send Code');
        await expectWrongCodeRefused('A4 enrolment', 'Verify & Create ID');
        say('PASS A4 (enrolment): a wrong code gives an error and no ABHA');

        say('WAITING: now type the real code and press Verify & Create ID.');
        // The wrong code's error stays on screen until the next submit; reading
        // it now would fail the row before the person has typed anything.
        await expect(failure()).toHaveCount(0, { timeout: HUMAN_MS });
        await afterEnrolCode();

        // A10 then A9, on the same transaction: no further code is needed.
        const input = dialog().locator('[data-testid="abha-new-address"]');
        let changed = false;
        if (await input.isVisible()) {
            const use = dialog().getByRole('button', { name: 'Use this address' });
            const taken = dialog().locator('[data-testid="abha-taken"]');
            const card = dialog().locator('text=Health ID Card');
            const suggestions = dialog().locator('[data-testid="abha-suggestions"] button');
            await input.fill('testuser');
            await use.click();
            await expect(taken.or(card).or(failure()).first()).toBeVisible({ timeout: 60_000 });
            if (await taken.isVisible()) say('PASS A10: a taken address is refused, and another can be picked');
            else if (await failure().isVisible()) say(`A10: ABDM answered: ${await failure().innerText()}`);
            else { changed = true; say('A10 not shown: ABDM accepted the address tried'); }
            if (!changed) {
                expect(await suggestions.count(), 'at least three suggestions').toBeGreaterThanOrEqual(3);
                await suggestions.first().click();
                await use.click();
                await expect(card.or(taken).or(failure()).first()).toBeVisible({ timeout: 60_000 });
                if (!await card.isVisible()) await failAfterInspect('A9', await failure().innerText().catch(() => 'the suggestion was refused'));
                say('PASS A9: a suggested address was created');
            }
        }
        await expectCardImage('A8 card');
        await dialog().locator('button:has-text("Link to Patient")').click();
        await expect(dialog()).toHaveCount(0, { timeout: 30_000 });
        await expectIdentifiers();
        expect(await countPatients(), 'no duplicate patient').toBe(before.patients);
        if (before.number) {
            expect((await identifier('abha-number')) === before.number, 'ABDM returned the existing ABHA').toBe(true);
        }
        say(`PASS A8: ${before.number ? 'the existing ABHA came back and ' : ''}no duplicate patient was made`);
    });
});
