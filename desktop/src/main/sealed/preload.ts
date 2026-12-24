/** What the sealed records window's pages may ask of the app: the connector's four actions. */
import { contextBridge, ipcRenderer } from 'electron';
import type { DesktopConnector } from '../../shared/sealed/connector';

const connector: DesktopConnector = {
    request: () => ipcRenderer.invoke('connector:request'),
    join: (code) => ipcRenderer.invoke('connector:join', code),
    status: () => ipcRenderer.invoke('connector:status'),
    stop: () => ipcRenderer.invoke('connector:stop')
};

contextBridge.exposeInMainWorld('nalamdeskConnector', connector);
