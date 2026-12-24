/** The sealed records window. Nothing of the usual app starts beside it. */
import { app, BrowserWindow, dialog, ipcMain, net, protocol, session, shell } from 'electron';
import { existsSync } from 'node:fs';
import { hostname } from 'node:os';
import * as path from 'node:path';
import { getCloudServiceUrl } from '../../shared/runtime-config';
import { PRIVACY_URL, TERMS_URL } from '../../shared/terms';
import { ElectronSafeStorageDeviceKeyStore } from '../services/DeviceKeyStore';
import { loadConnector } from './connector';
import { connectorHost } from './connector-host';
import { SEALED_ORIGIN, SEALED_SCHEME, sealedHandler } from './shell';

const ALLOWED = [`${SEALED_ORIGIN}/`, 'blob:', 'data:', 'devtools:'];

export function startSealed(service: string): void {
    // Has to happen before the app is ready.
    protocol.registerSchemesAsPrivileged([{
        scheme: SEALED_SCHEME,
        privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, codeCache: true }
    }]);
    if (!app.requestSingleInstanceLock()) {
        app.quit();
        return;
    }
    app.on('window-all-closed', () => app.quit());

    void app.whenReady().then(() => {
        const webRoot = path.join(__dirname, '../../sealed-web');
        if (!existsSync(path.join(webRoot, 'app.html'))) {
            dialog.showErrorBox('NalamDesk', 'Sealed records are not built. Run npm run build:sealed.');
            app.quit();
            return;
        }

        const records = session.fromPartition('persist:sealed');
        const send = ((input: string, init?: RequestInit) => net.fetch(input, init)) as typeof globalThis.fetch;
        records.protocol.handle(SEALED_SCHEME, sealedHandler({ service, webRoot, fetch: send }));
        // The camera reads join codes; nothing else is asked for.
        records.setPermissionRequestHandler((_contents, permission, callback) => callback(permission === 'media'));
        records.setPermissionCheckHandler((_contents, permission) => permission === 'media');
        records.webRequest.onBeforeRequest((details, callback) =>
            callback({ cancel: !ALLOWED.some((prefix) => details.url.startsWith(prefix)) }));

        const connector = connectorHost({
            dir: path.join(app.getPath('userData'), 'sealed-connector'),
            keyStore: new ElectronSafeStorageDeviceKeyStore(), service, name: hostname(), load: loadConnector, fetch: send,
            // A source run, which this is, takes the addresses from its environment.
            cloud: { relayUrl: getCloudServiceUrl('relay'), bookingUrl: getCloudServiceUrl('booking'), appVersion: app.getVersion() }
        });
        /** Only this app's own pages may ask. */
        const offer = (action: string, work: (...args: any[]) => unknown) =>
            ipcMain.handle(`connector:${action}`, (event, ...args) => {
                if (!event.senderFrame?.url.startsWith(`${SEALED_ORIGIN}/`)) throw new Error('Not allowed');
                return work(...args);
            });
        offer('request', () => connector.request());
        offer('join', (code) => connector.join(String(code)));
        offer('status', () => connector.status());
        offer('stop', () => connector.stop());
        void connector.start().catch((error) => console.error('[sealed] the connector did not start', error));

        const window = new BrowserWindow({
            width: 1000, height: 800, title: 'NalamDesk',
            webPreferences: {
                session: records, nodeIntegration: false, contextIsolation: true, sandbox: true,
                preload: path.join(__dirname, 'preload.js')
            }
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
