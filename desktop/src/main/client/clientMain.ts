// The app in client mode (#194): a window onto a NalamDesk Server. No
// database, vault, Cloud identity, backups or local API server run here;
// the bundled UI talks to the server through this process, which pins the
// server's certificate and adds the computer's device credential.

import { askBeforeLosingText } from '../leaveWarning';
import { app, BrowserWindow, dialog, ipcMain, session, shell } from 'electron';
import * as path from 'node:path';
import { autoUpdater } from 'electron-updater';
import log from 'electron-log';
import { getDevUiProxyUrl, isDevRuntime } from '../../shared/runtime-config';
import { configureUserDataPath, safeStorageCipher } from './electron-env';
import { forgetServerConnection, loadServerConnection, saveServerConnection, type ServerConnection } from './connection-store';
import { registerDeviceKey } from './register-device-key';
import { createPinnedTransport } from './pinned-transport';
import { preferLinuxGnomeLibsecret } from '../linuxKeyring';
import type { ServerTransport } from '../../shared/server-client';
import { ClientStreams, sanitizeRendererRequest } from './client-bridge';
import { olderServerVersion, sendUnlessPlanWouldBeLost, serverRelease } from './server-age';
import { bindUpdateIpc, createUpdateService, type UpdaterPort } from '../updates/updateService';

const isDev = isDevRuntime(app.isPackaged);
const userDataPath = configureUserDataPath();

// Linux: force gnome-libsecret before Chromium/OSCrypt picks basic_text.
preferLinuxGnomeLibsecret(app.commandLine);

// Set by openConnection() once the app is ready, before any window exists.
let connection: ServerConnection | null = null;
let connectionError: string | null = null;
let transport: ServerTransport;

// safeStorage works only after `ready` on Windows and Linux (macOS allows it
// earlier), so the device credential cannot be read while this module loads.
function openConnection(): void {
    try {
        connection = loadServerConnection(userDataPath, safeStorageCipher);
        if (!connection) connectionError = 'CONNECTION_UNREADABLE';
    } catch (e) {
        // The keychain could not open the device credential (another OS user,
        // a reset keychain): the computer must join again.
        log.warn(`[Client] Could not read the server connection: ${(e as Error).message}`);
        connectionError = 'DEVICE_CREDENTIAL_UNREADABLE';
    }
    useConnection();
}

function useConnection(): void {
    transport = createPinnedTransport({
        serverUrl: connection?.serverUrl ?? 'https://invalid.localhost',
        pinnedCert: connection?.pinnedCert ?? null,
        deviceToken: connection?.deviceToken ?? null,
        relay: connection?.relay ?? null,
        deviceKey: connection?.deviceKey ?? null
    });
}

async function registerKey(): Promise<void> {
    if (!connection) return;
    try {
        const outcome = await registerDeviceKey(connection, transport, (next) => {
            saveServerConnection(userDataPath, next, safeStorageCipher);
            connection = next;
            useConnection();
        });
        if (outcome === 'refused') log.warn('[Client] The server holds another key for this computer. Join again to use remote access.');
    } catch (e) {
        log.warn(`[Client] Could not save this computer's key: ${(e as Error).message}`);
    }
}

const streams = new ClientStreams(() => transport);
let mainWindow: BrowserWindow | null = null;

const staticPath = isDev
    ? path.join(__dirname, '../../../dist/nalamdesk/browser')
    : path.join(app.getAppPath(), 'dist/nalamdesk/browser');

function isOwnWindow(event: Electron.IpcMainInvokeEvent): boolean {
    return !!mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents;
}

ipcMain.handle('client:info', (event) => {
    if (!isOwnWindow(event)) return null;
    return {
        serverUrl: connection?.serverUrl ?? null,
        deviceName: connection?.deviceName ?? null,
        pinned: !!connection?.pinnedCert,
        appVersion: app.getVersion(),
        error: connectionError
    };
});

ipcMain.handle('client:request', async (event, input) => {
    if (!isOwnWindow(event) || !connection) throw new Error('NOT_CONNECTED');
    const req = sanitizeRendererRequest(input);
    if (!req) throw new Error('REQUEST_NOT_ALLOWED');
    return sendUnlessPlanWouldBeLost(transport, req);
});

ipcMain.handle('client:streamOpen', (event, id: string, input) => {
    if (!isOwnWindow(event) || !connection) return false;
    const sender = event.sender;
    return streams.start(id, input, {
        chunk: (streamId, text) => { if (!sender.isDestroyed()) sender.send('client:streamChunk', streamId, text); },
        end: (streamId, result) => { if (!sender.isDestroyed()) sender.send('client:streamEnd', streamId, result); }
    });
});

ipcMain.handle('client:streamClose', (event, id: string) => {
    if (isOwnWindow(event)) streams.stop(id);
});

// Leaves the server: forget the address and credential and restart as a
// fresh install. The admin can also revoke the computer on the server.
ipcMain.handle('client:disconnect', (event) => {
    if (!isOwnWindow(event)) return false;
    streams.stopAll();
    forgetServerConnection(userDataPath);
    app.relaunch();
    app.exit(0);
    return true;
});

// Updates (#211): the same in-app panel as the single-PC app, following the
// release the server runs. The server is upgraded by whoever runs it.
const updateService = createUpdateService({
    updater: autoUpdater as unknown as UpdaterPort,
    isPackaged: app.isPackaged,
    env: process.env,
    platform: process.platform,
    isAppImage: Boolean(process.env['APPIMAGE']),
    getVersion: () => app.getVersion(),
    send: (channel, payload) => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
    },
    openExternal: (url) => (url.startsWith('https://') ? shell.openExternal(url) : undefined),
    serverRelease: async () => (connection ? serverRelease(transport) : null)
});
bindUpdateIpc(ipcMain, updateService, (event) => isOwnWindow(event as Electron.IpcMainInvokeEvent));
autoUpdater.logger = log;

ipcMain.handle('client:openExternal', async (event, url: string) => {
    if (!isOwnWindow(event)) return;
    if (typeof url === 'string' && url.startsWith('https://')) await shell.openExternal(url);
});

/** Said once per launch; the window stays usable underneath. */
async function warnIfServerIsOlder(): Promise<void> {
    if (!connection || !mainWindow) return;
    const version = await olderServerVersion(transport);
    if (!version || !mainWindow) return;
    await dialog.showMessageBox(mainWindow, {
        type: 'warning',
        title: 'Update the clinic server',
        message: `The clinic server is on version ${version}; this computer is on ${app.getVersion()}.`,
        detail: 'Ask whoever runs the server to update it. Until then, a visit with a review date or tests cannot be saved, '
            + 'and Pharmacy, Follow-ups, Reports, lab results and the queue board do not work.'
    });
}

function applySecurityPolicy(): void {
    const csp = isDev
        ? "default-src 'self' 'unsafe-inline' data:; script-src 'self' 'unsafe-eval' 'unsafe-inline'; connect-src 'self' ws://localhost:* ws://127.0.0.1:*; img-src 'self' data:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:;"
        : "default-src 'self' 'unsafe-inline' data:; script-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:;";
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
        callback({ responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [csp] } });
    });
    session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
    // The window loads only the bundled UI (or the dev server); the
    // server is reached through this process, never from the page.
    session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
        let url: URL;
        try {
            url = new URL(details.url);
        } catch {
            return callback({ cancel: true });
        }
        const local = url.protocol === 'file:' || url.protocol === 'devtools:'
            || (isDev && (url.hostname === 'localhost' || url.hostname === '127.0.0.1'));
        const fonts = url.protocol === 'https:' && (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com');
        callback({ cancel: !(local || fonts) });
    });
}

async function createWindow(): Promise<void> {
    mainWindow = new BrowserWindow({
        width: 1280,
        height: 800,
        title: connection ? `NalamDesk — ${new URL(connection.serverUrl).host}` : 'NalamDesk',
        icon: isDev ? path.join(__dirname, '../../../build/icon.png') : path.join(app.getAppPath(), 'build/icon.png'),
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            preload: path.join(__dirname, 'client-preload.js')
        }
    });
    mainWindow.setMenu(null);
    askBeforeLosingText(mainWindow);
    mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    mainWindow.on('closed', () => {
        streams.stopAll();
        mainWindow = null;
    });
    if (isDev) {
        await mainWindow.loadURL(getDevUiProxyUrl());
    } else {
        await mainWindow.loadFile(path.join(staticPath, 'index.html'));
    }
}

if (app.requestSingleInstanceLock()) {
    app.on('second-instance', () => {
        if (mainWindow?.isMinimized()) mainWindow.restore();
        mainWindow?.focus();
    });
    void app.whenReady().then(async () => {
        openConnection();
        applySecurityPolicy();
        // The UI checks for updates at launch and offers the update.
        await createWindow();
        void warnIfServerIsOlder();
        void registerKey();
    });
    app.on('window-all-closed', () => app.quit());
    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) void createWindow();
    });
} else {
    app.quit();
}
