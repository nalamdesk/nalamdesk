/**
 * Runs the two shipped things against each other: the packaged desktop app
 * (electron-builder --dir) and a staged NalamDesk Server with its own Node.
 * Nothing is stubbed between them, so the app's real TLS stack and the
 * operating system's keychain are both exercised.
 */
import { _electron as electron, expect, type ElectronApplication, type Page } from '@playwright/test';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';

const ROOT = path.resolve(__dirname, '../..');
const RELEASE = path.join(ROOT, 'release');
const SERVER = path.join(RELEASE, 'server', 'nalamdesk-server');

export const ADMIN_PASSWORD = 'Packaged-Join-123';

function packagedApp(): string {
    const macDir = ['mac-arm64', 'mac'].find((dir) => fs.existsSync(path.join(RELEASE, dir))) ?? 'mac';
    const candidates: Partial<Record<NodeJS.Platform, string>> = {
        linux: path.join(RELEASE, 'linux-unpacked', 'nalamdesk-desktop'),
        win32: path.join(RELEASE, 'win-unpacked', 'NalamDesk.exe'),
        darwin: path.join(RELEASE, macDir, 'NalamDesk.app', 'Contents', 'MacOS', 'NalamDesk')
    };
    const file = process.env['NALAMDESK_PACKAGED_APP'] ?? candidates[process.platform];
    if (!file || !fs.existsSync(file)) throw new Error(`No packaged app at ${file}. See e2e/packaged/README.md.`);
    return file;
}

export function tempDir(name: string): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), `nalamdesk-${name}-`));
}

export function freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const probe = net.createServer();
        probe.once('error', reject);
        probe.listen(0, '127.0.0.1', () => {
            const { port } = probe.address() as net.AddressInfo;
            probe.close(() => resolve(port));
        });
    });
}

export interface ClinicServer {
    port: number;
    joinCode: () => string;
    devices: () => string;
    stop: () => Promise<void>;
}

/** `init` then `start`, the same commands an operator runs. */
export async function startServer(extraEnv: Record<string, string> = {}): Promise<ClinicServer> {
    const node = path.join(SERVER, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node');
    const main = path.join(SERVER, 'app', 'dist', 'server', 'server', 'headless', 'main.js');
    if (!fs.existsSync(node)) throw new Error(`No staged server at ${SERVER}. See e2e/packaged/README.md.`);
    const dataDir = tempDir('server');
    const port = await freePort();
    const env = {
        ...process.env,
        NALAMDESK_NO_DOTENV: '1',
        NALAMDESK_DATA_DIR: dataDir,
        NALAMDESK_HOST: '127.0.0.1',
        NALAMDESK_PORT: String(port),
        ...extraEnv
    };
    const cli = (...args: string[]) => execFileSync(node, [main, ...args], {
        env: { ...env, NALAMDESK_ADMIN_PASSWORD: ADMIN_PASSWORD }, encoding: 'utf8'
    });
    cli('init', '--clinic-name', 'Packaged Join Test Clinic');

    let output = '';
    const child: ChildProcess = spawn(node, [main, 'start'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout!.on('data', (chunk) => { output += chunk; });
    child.stderr!.on('data', (chunk) => { output += chunk; });
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    await expect.poll(() => {
        if (child.exitCode !== null) throw new Error(`The server stopped:\n${output}`);
        return new Promise<boolean>((resolve) => {
            const socket = net.connect(port, '127.0.0.1', () => { socket.destroy(); resolve(true); });
            socket.once('error', () => resolve(false));
        });
    }, { timeout: 60000 }).toBe(true);

    return {
        port,
        joinCode: () => {
            const code = /[0-9A-Z]{5}(-[0-9A-Z]{5}){3}/.exec(cli('join-code'))?.[0];
            if (!code) throw new Error('The server issued no join code.');
            return code;
        },
        devices: () => cli('devices', 'list'),
        stop: async () => { child.kill(); await exited; }
    };
}

export interface DesktopApp {
    app: ElectronApplication;
    window: Page;
}

export async function launchDesktop(userData: string, extraEnv: Record<string, string> = {}): Promise<DesktopApp> {
    const flags = (process.env['NALAMDESK_E2E_CHROMIUM_FLAGS'] ?? '').split(' ').filter(Boolean);
    const app = await electron.launch({
        executablePath: packagedApp(),
        args: [...flags, `--user-data-dir=${userData}`],
        env: { ...process.env, ...extraEnv } as Record<string, string>
    });
    const window = await app.firstWindow();
    await window.waitForLoadState('domcontentloaded');
    return { app, window };
}

/** Fills in the first-run "Connect to a NalamDesk Server" form and submits it. */
export async function submitJoin(window: Page, serverUrl: string, code: string): Promise<void> {
    await window.getByTestId('connect-server-start').click();
    const form = window.getByTestId('connect-server-form');
    await form.locator('#server-url').fill(serverUrl);
    await form.locator('#server-join-code').fill(code);
    await form.locator('#server-device-name').fill('Reception');
    await form.locator('button[type="submit"]').click();
}

/**
 * Joins and waits for the app to quit. The app relaunches itself here; the
 * relaunch is switched off so the test can start the next run and watch it.
 */
export async function joinAndQuit({ app, window }: DesktopApp, serverUrl: string, code: string): Promise<void> {
    await app.evaluate(({ app }) => { app.relaunch = () => undefined; });
    const closed = app.waitForEvent('close');
    await submitJoin(window, serverUrl, code);
    await expect(window.getByText('Restarting NalamDesk')).toBeVisible({ timeout: 30000 });
    await closed;
}

/** The second run: the app is now a client, and the admin signs in to the server. */
export async function signInAsClient({ window }: DesktopApp, host: string): Promise<void> {
    await expect(window.getByTestId('server-connection-info')).toContainText(`Server: ${host}`, { timeout: 30000 });
    await expect(window.getByText('can no longer read its server credential')).toHaveCount(0);
    await window.locator('input[name="username"]').fill('admin');
    await window.locator('input[name="password"]').fill(ADMIN_PASSWORD);
    await window.locator('button[type="submit"]').click();
    await expect(window.locator('app-main-layout')).toBeVisible({ timeout: 30000 });
}
