import { describe, expect, it, vi } from 'vitest';
import { bindUpdateIpc, createUpdateService, type UpdaterPort } from './updateService';

function mockUpdater(overrides: Partial<UpdaterPort> = {}): UpdaterPort {
    const listeners = new Map<string, Array<(...args: any[]) => void>>();
    return {
        autoDownload: true,
        autoInstallOnAppQuit: true,
        setFeedURL: vi.fn(),
        checkForUpdates: vi.fn(),
        downloadUpdate: vi.fn(),
        quitAndInstall: vi.fn(),
        on: vi.fn((event: string, listener: (...args: any[]) => void) => {
            const list = listeners.get(event) || [];
            list.push(listener);
            listeners.set(event, list);
        }),
        ...overrides
    };
}

function createService(updater: UpdaterPort, extra: Record<string, unknown> = {}) {
    const send = vi.fn();
    const openExternal = vi.fn();
    const service = createUpdateService({
        updater,
        isPackaged: true,
        env: { NALAMDESK_UPDATE_FEED_URL: 'https://updates.example.clinic/nalamdesk' },
        platform: 'win32',
        isAppImage: false,
        getVersion: () => '0.0.8',
        send,
        openExternal,
        ...extra
    } as any);
    return { service, send, openExternal, updater };
}

describe('a computer joined to a clinic server', () => {
    const feed = 'https://updates.example.clinic/nalamdesk';
    const offering = (version: string, files: string[] = [`NalamDesk-Setup-${version}.exe`]) =>
        mockUpdater({ checkForUpdates: vi.fn().mockResolvedValue({ updateInfo: { version, files: files.map((url) => ({ url })) } }) });
    const joined = (updater: UpdaterPort, server: string | null, extra: Record<string, unknown> = {}) =>
        createService(updater, { serverRelease: async () => server, ...extra });

    it.each([['newer', '0.0.9'], ['older', '0.0.7']])('is offered its server\'s release when it is %s', async (_which, server) => {
        const updater = offering(server);
        const { service } = joined(updater, server);
        const status = await service.check({ source: 'startup' });
        expect(status).toMatchObject({ state: 'available', availableVersion: server, serverVersion: server, currentVersion: '0.0.8' });
        expect(updater.setFeedURL).toHaveBeenCalledWith({ provider: 'generic', url: `${feed}/v${server}` });
        expect(updater.allowDowngrade).toBe(true);
    });

    it('asks nothing of the feed when it already runs that release', async () => {
        const updater = offering('0.0.9');
        const status = await joined(updater, '0.0.8').service.check({ source: 'manual' });
        expect(status).toMatchObject({ state: 'up-to-date', serverVersion: '0.0.8' });
        expect(updater.checkForUpdates).not.toHaveBeenCalled();
    });

    it('is offered nothing while the server\'s release is not known', async () => {
        const updater = offering('0.0.9');
        const status = await joined(updater, null).service.check({ source: 'startup' });
        expect(status).toMatchObject({ state: 'skipped', reason: 'server-version-unknown' });
        expect(updater.checkForUpdates).not.toHaveBeenCalled();
    });

    it('follows the server when it moves while the app is running', async () => {
        let server = '0.0.9';
        const updater = mockUpdater({ checkForUpdates: vi.fn(async () => ({ updateInfo: { version: server } })) });
        const { service } = createService(updater, { serverRelease: async () => server });
        await service.check({ source: 'startup' });
        server = '0.0.10';
        expect(await service.check({ source: 'manual' })).toMatchObject({ availableVersion: '0.0.10' });
        expect(updater.setFeedURL).toHaveBeenLastCalledWith({ provider: 'generic', url: `${feed}/v0.0.10` });
    });

    it('takes no other release than the server\'s from a feed', async () => {
        const status = await joined(offering('0.0.12'), '0.0.9').service.check({ source: 'manual' });
        expect(status.state).toBe('error');
    });

    it.each([
        ['darwin', 'NalamDesk-0.0.9-arm64.dmg'],
        ['linux', 'nalamdesk-desktop_0.0.9_amd64.deb']
    ])('on %s, without self-update, downloads the server release\'s installer', async (platform, file) => {
        const { service, openExternal } = joined(offering('0.0.9', [file]), '0.0.9', { platform });
        const status = await service.check({ source: 'manual' });
        expect(status.downloadPageUrl).toBe(`${feed}/v0.0.9/${file}`);
        await service.download();
        expect(openExternal).toHaveBeenCalledWith(`${feed}/v0.0.9/${file}`);
    });

    it('never makes an installer link from an address in the feed', async () => {
        const status = await joined(offering('0.0.9', ['https://elsewhere.example/x.dmg']), '0.0.9', { platform: 'darwin' }).service.check();
        expect(status.downloadPageUrl).not.toContain('elsewhere');
    });

    it('leaves a single-computer clinic on the latest release, never an older one', async () => {
        const updater = offering('0.0.7');
        const status = await createService(updater).service.check({ source: 'manual' });
        expect(status.state).toBe('up-to-date');
        expect(updater.allowDowngrade).toBeUndefined();
    });
});

describe('DesktopUpdateService', () => {
    it('skips unpackaged / development builds', async () => {
        const updater = mockUpdater();
        const { service } = createService(updater, { isPackaged: false });
        const status = await service.check({ source: 'startup' });
        expect(status.state).toBe('skipped');
        expect(status.reason).toBe('unpackaged');
        expect(updater.checkForUpdates).not.toHaveBeenCalled();
    });

    it('reports an available update from a mocked feed', async () => {
        const updater = mockUpdater({
            checkForUpdates: vi.fn().mockResolvedValue({
                updateInfo: {
                    version: '0.0.9',
                    releaseNotes: 'Queue fix',
                    path: 'NalamDesk-Setup-0.0.9.exe'
                }
            })
        });
        const { service, send } = createService(updater);
        const status = await service.check({ source: 'startup' });
        expect(status.state).toBe('available');
        expect(status.currentVersion).toBe('0.0.8');
        expect(status.availableVersion).toBe('0.0.9');
        expect(status.releaseNotes).toBe('Queue fix');
        expect(status.canQuitAndInstall).toBe(true);
        expect(status.verifiedSignature).toBe(false);
        expect(status.integrityNote).not.toMatch(/verified signature|fully signed/i);
        expect(updater.setFeedURL).toHaveBeenCalledWith({
            provider: 'generic',
            url: 'https://updates.example.clinic/nalamdesk'
        });
        expect(updater.autoDownload).toBe(false);
        expect(send).toHaveBeenCalled();
    });

    it('reports up-to-date when the feed matches the running version', async () => {
        const updater = mockUpdater({
            checkForUpdates: vi.fn().mockResolvedValue({
                updateInfo: { version: '0.0.8' }
            })
        });
        const { service } = createService(updater);
        const status = await service.check({ source: 'manual' });
        expect(status.state).toBe('up-to-date');
        expect(status.source).toBe('manual');
    });

    it('maps a download failure to a plain error and leaves status usable', async () => {
        const updater = mockUpdater({
            checkForUpdates: vi.fn().mockResolvedValue({
                updateInfo: { version: '0.0.9', path: 'NalamDesk-Setup-0.0.9.exe' }
            }),
            downloadUpdate: vi.fn().mockRejectedValue(new Error('getaddrinfo ENOTFOUND updates.example.clinic'))
        });
        const { service } = createService(updater);
        await service.check({ source: 'manual' });
        const status = await service.download();
        expect(status.state).toBe('error');
        expect(status.error).toMatch(/network/i);
        expect(service.getStatus().state).toBe('error');
        expect(updater.quitAndInstall).not.toHaveBeenCalled();
    });

    it('opens the download page on Linux .deb instead of quitAndInstall', async () => {
        const updater = mockUpdater({
            checkForUpdates: vi.fn().mockResolvedValue({
                updateInfo: { version: '0.0.9', path: 'nalamdesk-desktop_0.0.9_amd64.deb' }
            })
        });
        const { service, openExternal } = createService(updater, {
            platform: 'linux',
            isAppImage: false
        });
        const available = await service.check({ source: 'manual' });
        expect(available.applyMode).toBe('open-download-page');
        expect(available.canQuitAndInstall).toBe(false);
        await service.download();
        expect(openExternal).toHaveBeenCalled();
        expect(updater.downloadUpdate).not.toHaveBeenCalled();
        expect(updater.quitAndInstall).not.toHaveBeenCalled();
    });

    it('cancels an in-flight download and keeps the app usable', async () => {
        let finishDownload: (value?: unknown) => void = () => undefined;
        const updater = mockUpdater({
            checkForUpdates: vi.fn().mockResolvedValue({
                updateInfo: { version: '0.0.9', path: 'NalamDesk-Setup-0.0.9.exe' }
            }),
            downloadUpdate: vi.fn().mockImplementation(() => new Promise((resolve) => {
                finishDownload = resolve;
            }))
        });
        const { service } = createService(updater);
        await service.check({ source: 'manual' });
        const downloading = service.download();
        const cancelled = service.cancel();
        expect(cancelled.state).toBe('available');
        finishDownload();
        const after = await downloading;
        expect(after.state).toBe('available');
        expect(after.error).toBeUndefined();
    });

    it('binds updates IPC without touching the vault', async () => {
        const updater = mockUpdater({
            checkForUpdates: vi.fn().mockResolvedValue({ updateInfo: { version: '0.0.8' } })
        });
        const { service } = createService(updater);
        const handle = vi.fn();
        bindUpdateIpc({ handle } as any, service);
        expect(handle).toHaveBeenCalledWith('updates:check', expect.any(Function));
        expect(handle).toHaveBeenCalledWith('updates:download', expect.any(Function));
        expect(handle).toHaveBeenCalledWith('updates:install', expect.any(Function));
        expect(handle).toHaveBeenCalledWith('updates:cancel', expect.any(Function));
        expect(handle).toHaveBeenCalledWith('updates:status', expect.any(Function));
    });

    it('answers only the allowed window when a guard is given (client mode)', async () => {
        const updater = mockUpdater({
            checkForUpdates: vi.fn().mockResolvedValue({ updateInfo: { version: '0.0.8' } })
        });
        const { service } = createService(updater);
        const handlers = new Map<string, (event: unknown, opts?: unknown) => any>();
        const handle = vi.fn((channel: string, fn: any) => { handlers.set(channel, fn); });
        const own = { sender: 'own' };
        bindUpdateIpc({ handle } as any, service, (event) => event === own);

        const refused = await handlers.get('updates:check')!({ sender: 'other' }, { source: 'manual' });
        expect(refused.state).toBe('idle');
        expect(updater.checkForUpdates).not.toHaveBeenCalled();

        const allowed = await handlers.get('updates:check')!(own, { source: 'manual' });
        expect(allowed.state).toBe('up-to-date');
        expect(updater.checkForUpdates).toHaveBeenCalledTimes(1);
        expect((await handlers.get('updates:status')!(own)).state).toBe('up-to-date');
    });

    it('refuses download when the app is already up to date', async () => {
        const updater = mockUpdater({
            checkForUpdates: vi.fn().mockResolvedValue({ updateInfo: { version: '0.0.8' } })
        });
        const { service } = createService(updater);
        await service.check({ source: 'manual' });
        const status = await service.download();
        expect(status.state).toBe('error');
        expect(status.error).toMatch(/ready to download/i);
        expect(updater.downloadUpdate).not.toHaveBeenCalled();
    });

    it('does not quitAndInstall until an update has downloaded', async () => {
        const updater = mockUpdater({
            checkForUpdates: vi.fn().mockResolvedValue({
                updateInfo: { version: '0.0.9', path: 'NalamDesk-Setup-0.0.9.exe' }
            }),
            downloadUpdate: vi.fn().mockResolvedValue(undefined)
        });
        const { service } = createService(updater);
        await service.check({ source: 'manual' });
        await service.install();
        expect(updater.quitAndInstall).not.toHaveBeenCalled();
        await service.download();
        await service.install();
        expect(updater.quitAndInstall).toHaveBeenCalledWith(false, true);
    });

    it('skips when no feed is configured and ignores updater events until a download starts', async () => {
        const updater = mockUpdater();
        const { service, send } = createService(updater, { env: { NALAMDESK_UPDATE_PROVIDER: 'generic' } });
        const skipped = await service.check({ source: 'startup' });
        expect(skipped.state).toBe('skipped');
        expect(skipped.reason).toBe('no-feed');
        const progress = (updater.on as any).mock.calls.find((call: any[]) => call[0] === 'download-progress')[1];
        const downloaded = (updater.on as any).mock.calls.find((call: any[]) => call[0] === 'update-downloaded')[1];
        const errored = (updater.on as any).mock.calls.find((call: any[]) => call[0] === 'error')[1];
        progress({ percent: 50 });
        downloaded();
        expect(service.getStatus().state).toBe('skipped');
        errored(new Error('getaddrinfo ENOTFOUND x'));
        expect(service.getStatus().state).toBe('error');
        expect(send).toHaveBeenCalled();
    });

    it('rejects an insecure HTTP artifact URL from the feed', async () => {
        const updater = mockUpdater({
            checkForUpdates: vi.fn().mockResolvedValue({
                updateInfo: { version: '0.0.9', files: [{ url: 'http://evil.example/nalamdesk.exe' }] }
            })
        });
        const { service } = createService(updater);
        const status = await service.check({ source: 'manual' });
        expect(status.state).toBe('error');
        expect(status.error).toMatch(/insecure HTTP/i);
    });
});
