/** What the sealed records window's pages may ask of the app. */
import { contextBridge, ipcRenderer } from 'electron';
import type { DesktopConnector } from '../../shared/sealed/connector';

const connector: DesktopConnector = {
    request: () => ipcRenderer.invoke('connector:request'),
    join: (code) => ipcRenderer.invoke('connector:join', code),
    status: () => ipcRenderer.invoke('connector:status'),
    stop: () => ipcRenderer.invoke('connector:stop')
};

contextBridge.exposeInMainWorld('nalamdeskConnector', connector);

/** The address given on the first screen, or null when the app was switched by hand; and taking it back. */
contextBridge.exposeInMainWorld('nalamdeskHosted', {
    address: () => ipcRenderer.invoke('hosted:address'),
    leave: () => ipcRenderer.invoke('hosted:leave')
});
