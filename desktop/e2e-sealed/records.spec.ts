import { expect, Page, test } from '@playwright/test';
import { ChildProcess, execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const desktop = path.join(__dirname, '..');
const PORT = 3911;
const origin = `http://localhost:${PORT}`;

let data: string;
let journal: ChildProcess;
let links: Record<string, string>;

test.beforeAll(async () => {
    data = fs.mkdtempSync(path.join(os.tmpdir(), 'sealed-e2e-'));
    const made = execFileSync('node', ['dist/sealed-tools/make-check-clinic.js', '--data', data, '--origin', origin,
        '--patients', '20', '--visits', '30', '--devices', 'desk,doctor'], { cwd: desktop, encoding: 'utf8' });
    links = Object.fromEntries([...made.matchAll(/^(\w+):\n(\S+)$/gm)].map((match) => [match[1], match[2]]));
    journal = spawn('node', ['dist/sealed-tools/journal.js'], {
        cwd: desktop, stdio: 'inherit',
        env: { ...process.env, NALAMDESK_SEALED_RECORDS: '1', NALAMDESK_SEALED_DATA: data, NALAMDESK_SEALED_PORT: String(PORT), NALAMDESK_SEALED_WEB: 'dist/sealed-web' }
    });
    await expect.poll(() => fetch(origin).then((r) => r.status, () => 0)).toBe(200);
});

test.afterAll(() => {
    journal?.kill();
    fs.rmSync(data, { recursive: true, force: true });
});

const results = (page: Page) => page.locator('#results');

async function open(page: Page, device: string) {
    page.on('console', (message) => console.log(`[${device}] ${message.type()}: ${message.text()}`));
    page.on('pageerror', (error) => console.log(`[${device}] page error: ${error.message}`));
    await page.goto(links[device]);
    await page.getByRole('button', { name: 'Open' }).click();
    await expect(results(page)).toContainText(/open: \d+ ms/);
}

/** How many bytes of the database this browser keeps as a file of its own, sealed. */
const onDisk = (page: Page) => page.evaluate(async () => {
    let bytes = 0;
    for await (const folder of (await navigator.storage.getDirectory() as any).values()) {
        if (folder.kind === 'directory') bytes += (await (await folder.getFileHandle('pages')).getFile()).size;
    }
    return bytes;
});

test('two devices save and see each other, and confirmed saves survive closing mid-save', async ({ browser }) => {
    const desk = await browser.newContext();
    const doctor = await browser.newContext();
    const deskPage = await desk.newPage();
    const doctorPage = await doctor.newPage();
    await open(doctorPage, 'doctor');
    await open(deskPage, 'desk');

    await deskPage.getByRole('button', { name: 'Save ten' }).click();
    await expect(results(deskPage)).toContainText('Ten saves:');
    await expect(doctorPage.locator('#status')).toContainText(/Now at save \d+/);

    // One tab holds the records at a time.
    const second = await desk.newPage();
    await second.goto(links['desk']);
    await second.getByRole('button', { name: 'Open' }).click();
    await expect(results(second)).toContainText('already open in another tab');
    await second.close();

    await deskPage.getByRole('button', { name: 'Save until closed' }).click();
    // Check pressed now would count only the saves confirmed so far.
    await expect(deskPage.getByRole('button', { name: 'Check' })).toBeDisabled();
    await expect.poll(async () => parseInt(await deskPage.locator('#status').textContent() ?? '', 10) || 0).toBeGreaterThanOrEqual(15);
    await deskPage.close();

    const again = await desk.newPage();
    await open(again, 'desk');
    await expect(results(again)).toContainText('Later open');
    // The others may hold it in memory where the test's private window has no such files.
    if (browser.browserType().name() === 'chromium') expect(await onDisk(again)).toBeGreaterThan(0);
    await again.getByRole('button', { name: 'Check' }).click();
    await expect(results(again)).toContainText(/Confirmed saves present: (\d+) of \1, PASS/);
    await expect(results(again)).not.toContainText('ERROR');
    await expect(results(doctorPage)).not.toContainText('ALARM');

    await desk.close();
    await doctor.close();
});
