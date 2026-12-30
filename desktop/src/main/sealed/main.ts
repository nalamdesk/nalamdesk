/** The sealed records window. Nothing of the usual app starts beside it. */
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, net, powerSaveBlocker, protocol, session, shell, Tray } from 'electron';
import { autoUpdater } from 'electron-updater';
import { existsSync } from 'node:fs';
import { hostname } from 'node:os';
import * as path from 'node:path';
import { getCloudServiceUrl } from '../../shared/runtime-config';
import { PRIVACY_URL, TERMS_URL } from '../../shared/terms';
import { buildIdentityPath, readBuildIdentityFile } from '../appVersionInfo';
import { ElectronSafeStorageDeviceKeyStore } from '../services/DeviceKeyStore';
import { SEALED_WEB_ROOT } from './available';
import { forgetChoice } from './choice';
import { loadConnector } from './connector';
import { connectorHost } from './connector-host';
import { SEALED_ORIGIN, SEALED_SCHEME, sealedHandler } from './shell';
import { unattended } from './unattended';

const ALLOWED = [`${SEALED_ORIGIN}/`, 'blob:', 'data:', 'devtools:'];

/** `chosen` is true when the address was given on the first screen, so it can be taken back. */
export function startSealed(service: string, chosen = false): void {
    // Has to happen before the app is ready.
    protocol.registerSchemesAsPrivileged([{
        scheme: SEALED_SCHEME,
        privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, codeCache: true }
    }]);
    if (!app.requestSingleInstanceLock()) {
        app.quit();
        return;
    }
    let quitting = false;
    app.on('before-quit', () => { quitting = true; });

    void app.whenReady().then(() => {
        const webRoot = SEALED_WEB_ROOT;
        if (!existsSync(path.join(webRoot, 'app.html'))) {
            dialog.showErrorBox('NalamDesk', 'The hosted screens are not built. Run npm run build:sealed.');
            app.quit();
            return;
        }

        const records = session.fromPartition('persist:sealed');
        const send = ((input: string, init?: RequestInit) => net.fetch(input, init)) as typeof globalThis.fetch;
        let page = new AbortController();
        records.protocol.handle(SEALED_SCHEME, sealedHandler({ service, webRoot, fetch: send, pageGone: () => page.signal }));
        // The camera reads join codes; nothing else is asked for.
        records.setPermissionRequestHandler((_contents, permission, callback) => callback(permission === 'media'));
        records.setPermissionCheckHandler((_contents, permission) => permission === 'media');
        records.webRequest.onBeforeRequest((details, callback) =>
            callback({ cancel: !ALLOWED.some((prefix) => details.url.startsWith(prefix)) }));

        // The clinic computer has connections of its own to the service. A plain HTTP one allows
        // six, and its two open streams and the window's waiting requests together need more, so
        // that its answer, and the window's next save, would wait behind them until they time out.
        const own = session.fromPartition('sealed-connector');
        const connectorSend = ((input: string, init?: RequestInit) => own.fetch(input, init)) as typeof globalThis.fetch;

        let window: BrowserWindow | null = null;
        const show = () => {
            if (quitting) return;
            window?.show();
            window?.focus();
        };
        app.on('second-instance', show);
        app.on('activate', show);
        const keep = unattended({
            tray: () => {
                const icon = nativeImage.createFromPath(path.join(webRoot, 'screens/assets/icons/icon-192.png'));
                const tray = new Tray(icon.resize({ width: 16, height: 16 }));
                tray.setToolTip('NalamDesk clinic computer');
                tray.setContextMenu(Menu.buildFromTemplate([
                    { label: 'Open NalamDesk', click: show },
                    { type: 'separator' },
                    { label: 'Quit (ABDM and online booking stop)', click: () => app.quit() }
                ]));
                tray.on('click', show);
                return () => tray.destroy();
            },
            stayAwake: () => {
                const id = powerSaveBlocker.start('prevent-app-suspension');
                return () => powerSaveBlocker.stop(id);
            },
            // A run from source needs its environment, which a start at login would not have.
            openAtLogin: (on) => {
                if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: on, args: ['--hidden'] });
            }
        });
        app.on('window-all-closed', () => {
            if (!keep.on) app.quit();
        });

        const stamped = readBuildIdentityFile(buildIdentityPath(app.getAppPath()));
        const connector = connectorHost({
            onHold: (held) => {
                keep.hold(held);
                // With the tray gone, a hidden window could not be opened again.
                if (!held) show();
            },
            onOutdated: () => {
                // So that someone sees why ABDM and online booking have stopped.
                show();
                if (app.isPackaged) void autoUpdater.checkForUpdatesAndNotify().catch((error) => console.warn('[sealed] no update was found', error));
            },
            dir: path.join(app.getPath('userData'), 'sealed-connector'),
            keyStore: new ElectronSafeStorageDeviceKeyStore(), service, name: hostname(), load: loadConnector, fetch: connectorSend,
            // A test installer carries its addresses; a source run takes them from its environment.
            cloud: {
                relayUrl: getCloudServiceUrl('relay', stamped), bookingUrl: getCloudServiceUrl('booking', stamped),
                appVersion: app.getVersion()
            }
        });
        /** Only this app's own pages may ask. */
        const offer = (action: string, work: (...args: any[]) => unknown) =>
            ipcMain.handle(`connector:${action}`, (event, ...args) => {
                if (!event.senderFrame?.url.startsWith(`${SEALED_ORIGIN}/`)) throw new Error('Not allowed');
                return work(...args);
            });
        const window_ = (channel: string, work: () => unknown) => ipcMain.handle(channel, (event) => {
            if (!event.senderFrame?.url.startsWith(`${SEALED_ORIGIN}/`)) throw new Error('Not allowed');
            return work();
        });
        window_('hosted:address', () => chosen ? service : null);
        // Back to the first screen. Only an address given there can be taken back.
        window_('hosted:leave', async () => {
            if (!chosen) throw new Error('Not allowed');
            await connector.stop();
            await records.clearStorageData();
            forgetChoice(app.getPath('userData'));
            app.relaunch();
            app.exit(0);
        });
        offer('request', () => connector.request());
        offer('join', (code) => connector.join(String(code)));
        offer('status', () => connector.status());
        offer('stop', () => connector.stop());
        // Started at login, it waits in the tray; without a clinic computer to run, it shows.
        const hidden = process.argv.includes('--hidden')
            || (process.platform === 'darwin' && app.getLoginItemSettings().wasOpenedAtLogin);
        void connector.start()
            .catch((error) => console.error('[sealed] the connector did not start', error))
            .then(() => { if (hidden && !keep.on) show(); });

        window = new BrowserWindow({
            width: 1000, height: 800, title: 'NalamDesk', show: !hidden,
            webPreferences: {
                session: records, nodeIntegration: false, contextIsolation: true, sandbox: true,
                preload: path.join(__dirname, 'preload.js')
            }
        });
        window.on('close', (event) => {
            if (quitting || !keep.on) return;
            event.preventDefault();
            window?.hide();
        });
        // A reload, a sign-out and opening the clinic each replace the page. Once the new one is
        // in place, so that what the old one asked for while it loaded goes too.
        window.webContents.on('did-navigate', () => {
            page.abort();
            page = new AbortController();
        });
        window.setMenu(null);
        // Only the published terms open, in the person's own browser.
        window.webContents.setWindowOpenHandler(({ url }) => {
            if (url === TERMS_URL || url === PRIVACY_URL) void shell.openExternal(url);
            return { action: 'deny' };
        });
        window.webContents.on('will-navigate', (event, url) => {
            if (!url.startsWith(`${SEALED_ORIGIN}/`)) event.preventDefault();
        });
        void window.loadURL(`${SEALED_ORIGIN}/app.html`);
    });
}
