import { expect, test } from '@playwright/test';
import {
    joinAndQuit, launchDesktop, signInAsClient, startServer, submitJoin, tempDir,
    type ClinicServer, type DesktopApp
} from './harness';
import { makeCertificates, startTlsProxy } from './proxy';

let desktop: DesktopApp | undefined;
const cleanups: Array<() => Promise<unknown>> = [];

test.afterEach(async () => {
    await desktop?.app.close().catch(() => undefined);
    desktop = undefined;
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function server(env?: Record<string, string>): Promise<ClinicServer> {
    const started = await startServer(env);
    cleanups.push(started.stop);
    return started;
}

test('joins a server with its own self-signed certificate and signs in', async () => {
    const clinic = await server();
    const address = `127.0.0.1:${clinic.port}`;
    const userData = tempDir('desktop');

    desktop = await launchDesktop(userData);
    await joinAndQuit(desktop, address, clinic.joinCode());

    desktop = await launchDesktop(userData);
    await signInAsClient(desktop, address);
    expect(clinic.devices()).toContain('Reception');
});

test('refuses a join code made for another server', async () => {
    const [clinic, other] = [await server(), await server()];

    desktop = await launchDesktop(tempDir('desktop'));
    await submitJoin(desktop.window, `127.0.0.1:${clinic.port}`, other.joinCode());

    await expect(desktop.window.getByText('is not the one this join code is for')).toBeVisible({ timeout: 30000 });
    expect(clinic.devices()).not.toContain('Reception');
});

test('joins a hosted clinic whose certificate comes from an authority', async () => {
    const clinic = await server({ NALAMDESK_TLS: 'proxy' });
    const certificates = makeCertificates();
    const proxy = await startTlsProxy(clinic.port, certificates);
    cleanups.push(proxy.stop);
    const address = `localhost:${proxy.port}`;
    const trust = { NODE_EXTRA_CA_CERTS: certificates.caFile };
    const userData = tempDir('desktop');

    desktop = await launchDesktop(userData, trust);
    await joinAndQuit(desktop, address, clinic.joinCode());

    desktop = await launchDesktop(userData, trust);
    await signInAsClient(desktop, address);
    expect(clinic.devices()).toContain('Reception');
});

test('refuses a hosted address whose certificate no trusted authority signed', async () => {
    const clinic = await server({ NALAMDESK_TLS: 'proxy' });
    const proxy = await startTlsProxy(clinic.port, makeCertificates());
    cleanups.push(proxy.stop);

    desktop = await launchDesktop(tempDir('desktop'));
    await submitJoin(desktop.window, `localhost:${proxy.port}`, clinic.joinCode());

    await expect(desktop.window.getByText('Cannot reach that server')).toBeVisible({ timeout: 30000 });
    expect(clinic.devices()).not.toContain('Reception');
});
