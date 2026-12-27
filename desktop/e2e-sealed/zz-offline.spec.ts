import { expect, Page, test } from '@playwright/test';
import { ChildProcess, execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';

const desktop = path.join(__dirname, '..');
const PORT = 3915;
const origin = `http://localhost:${PORT}`;
const other = `http://localhost:${PORT + 1}`;
const PASSWORD = 'a long made-up password';
let data: string;
let journal: ChildProcess;

/** The second device's own line to the service, which can be cut. */
const sockets = new Set<net.Socket>();
const proxy = net.createServer((from) => {
    const to = net.connect(PORT, 'localhost');
    for (const s of [from, to]) { sockets.add(s); s.on('error', () => undefined); s.on('close', () => sockets.delete(s)); }
    from.pipe(to).pipe(from);
});
const connect = () => new Promise<void>((r) => proxy.listen(PORT + 1, () => r()));
const cut = () => { proxy.close(); sockets.forEach((s) => s.destroy()); };

test.beforeAll(async () => {
    data = fs.mkdtempSync(path.join(os.tmpdir(), 'sealed-offline-'));
    journal = spawn('node', ['dist/sealed-tools/journal.js'], {
        cwd: desktop, stdio: 'inherit',
        env: { ...process.env, NALAMDESK_SEALED_RECORDS: '1', NALAMDESK_SEALED_DATA: data, NALAMDESK_SEALED_PORT: String(PORT), NALAMDESK_SEALED_WEB: 'dist/sealed-web' }
    });
    await expect.poll(() => fetch(origin).then((r) => r.status, () => 0)).toBe(200);
    await connect();
});
test.afterAll(() => { cut(); journal?.kill(); fs.rmSync(data, { recursive: true, force: true }); });

const watch = (page: Page, who: string) => {
    const note = (what: string) => console.log(`[${who}] ${new Date().toISOString().slice(11, 23)} ${what}`);
    page.on('requestfailed', (r) => note(`request failed: ${r.url()} ${r.failure()?.errorText}`));
    page.on('response', (r) => { if (r.status() >= 400) note(`status ${r.status()}: ${r.url()}`); });
    page.on('framenavigated', (f) => { if (f === page.mainFrame()) note(`now at ${f.url()}`); });
    page.on('console', (m) => { if (/module script/.test(m.text())) note('module script failed'); });
    page.on('console', (m) => { if (!/Failed to load resource/.test(m.text())) console.log(`[${who}] ${m.type()}: ${m.text()}`); });
    page.on('pageerror', (e) => console.log(`[${who}] page error: ${e.message}`));
};

async function screens(page: Page, base: string) {
    await page.goto(`${base}/screens/index.html`);
    await page.evaluate(() => {
        const t = (window as any).nalamdeskSealed.transport;
        const send = t.request.bind(t);
        t.request = (r: any) => { if (r.headers?.authorization || r.headers?.Authorization) (window as any).auth = r.headers; return send(r); };
    });
    await page.locator('#username').fill('doctor');
    await page.locator('#password').fill(PASSWORD);
    await page.getByRole('button', { name: 'Login', exact: true }).click();
    await page.getByRole('link', { name: 'Patients', exact: true }).first().click();
    await expect(page.getByRole('heading', { name: 'Patients', exact: true })).toBeVisible();
}
const ipc = (page: Page, method: string, ...args: unknown[]) => page.evaluate(async ([method, args]) => {
    const w = window as any;
    const res = await w.nalamdeskSealed.transport.request({ method: 'POST', path: `/api/ipc/${method}`, headers: w.auth, body: JSON.stringify(args) });
    if (res.status !== 200) throw new Error(res.body);
    return JSON.parse(res.body);
}, [method as string, args as unknown[]] as const);
const patients = async (page: Page) => (await ipc(page, 'getPatients', '') as any[]);

async function addPatient(page: Page, name: string) {
    await page.getByRole('button', { name: '+ Add Patient', exact: true }).click();
    const d = page.getByRole('dialog', { name: 'Patient registration' });
    await d.locator('#pf-name').fill(name);
    await d.locator('#pf-mobile').fill('9876501234');
    await d.locator('#pf-age').fill('34');
    await d.locator('#pf-gender').selectOption('Female');
    await d.getByRole('button', { name: 'Save only', exact: true }).click();
    await expect(d).toBeHidden();
    await expect(page.locator(`.ag-row:has-text("${name}")`)).toBeVisible();
}

test('a clinic day with the internet cut in the middle', async ({ browser }) => {
    const a = await (await browser.newContext()).newPage();
    const b = await (await browser.newContext()).newPage();
    watch(a, 'A'); watch(b, 'B');
    const signIn = async (page: Page) => {
        await page.locator('#username').fill('doctor');
        await page.locator('#password').fill(PASSWORD);
        await page.getByRole('button', { name: 'Sign in', exact: true }).click();
        await expect(page.locator('#member')).toBeVisible();
    };

    await a.goto(`${origin}/app.html`);
    await a.locator('#invite').fill(execFileSync('node', ['dist/sealed-tools/invite.js', '--data', data], { cwd: desktop, encoding: 'utf8' }).trim());
    await a.locator('#admin-name').fill('Dr. Test');
    await a.locator('#admin-username').fill('doctor');
    await a.locator('#admin-password').fill(PASSWORD);
    await a.locator('#accept-terms').check();
    await a.getByRole('button', { name: 'Start', exact: true }).click();
    await a.getByRole('button', { name: 'I have written it down' }).click();
    await signIn(a);

    await b.goto(`${other}/app.html`);
    await b.locator('#accept-terms').check();
    await b.getByRole('button', { name: 'Ask to join' }).click();
    await expect(b.locator('#request')).toHaveValue(/.{20}/);
    await a.locator('#joining').fill(await b.locator('#request').inputValue());
    await a.locator('#joining-name').fill('Front desk');
    await a.getByRole('button', { name: 'Approve', exact: true }).click();
    await expect(a.locator('#join-code')).toHaveValue(/.{20}/);
    await b.locator('#ticket').fill(await a.locator('#join-code').inputValue());
    await b.getByRole('button', { name: 'Join', exact: true }).click();
    await expect(b.locator('#sign-in')).toBeVisible();

    await screens(a, origin);
    await screens(b, other);
    await addPatient(b, 'Shared Person');
    await expect.poll(async () => (await patients(a)).length).toBe(1);
    await b.evaluate(() => navigator.serviceWorker.ready.then(() => true));

    cut();
    console.log(new Date().toISOString().slice(11, 23), 'line cut');
    const started = Date.now();
    await addPatient(b, 'Offline Arrival');
    console.log('first save without the service took ms', Date.now() - started);
    await expect(b.getByRole('status').filter({ hasText: 'only on this device' })).toContainText('1 save is');
    const shared = (await patients(b)).find((p) => p.name === 'Shared Person');
    await ipc(b, 'savePatient', { ...shared, mobile: '9000000002' });
    await ipc(a, 'savePatient', { ...shared, mobile: '9000000001' });
    console.log('added', JSON.stringify(await ipc(b, 'addToQueue', { patientId: shared.id })));
    console.log('queue at B apart', JSON.stringify(await ipc(b, 'getQueue')));
    await expect(b.getByRole('status').filter({ hasText: 'only on this device' })).toContainText('3 saves are');
    await b.screenshot({ path: `test-results/${test.info().project.name}-banner.png` });

    // Closed and opened again with the line still cut: the pages come from the device.
    console.log(new Date().toISOString().slice(11, 23), 'reload');
    await b.reload();
    await screens(b, other);
    expect((await patients(b)).map((p) => p.name).sort()).toEqual(['Offline Arrival', 'Shared Person']);
    await expect(b.getByRole('status').filter({ hasText: 'only on this device' })).toContainText('3 saves are');

    console.log(new Date().toISOString().slice(11, 23), 'line back');
    await connect();
    await expect(b.getByRole('status').filter({ hasText: 'internet' })).toHaveCount(0, { timeout: 60_000 });
    await expect.poll(async () => (await patients(a)).length).toBe(2);
    expect((await patients(a)).find((p) => p.name === 'Shared Person').mobile).toBe('9000000001');
    expect((await patients(b)).find((p) => p.name === 'Shared Person').mobile).toBe('9000000001');
    const queue = await ipc(a, 'getQueue') as any[];
    console.log('queue at A', JSON.stringify(queue.map((q) => q.token_number)));
    console.log('queue at B after', JSON.stringify(await ipc(b, 'getQueue')));

    await b.goto(`${other}/app.html`);
    await signIn(b);
    await expect(b.locator('#review-list li strong')).toHaveText('Patient details');
    await b.locator('#review').screenshot({ path: `test-results/${test.info().project.name}-review.png` });
    await b.locator('#review-list button').click();
    await expect(b.locator('#review')).toBeHidden();
});
