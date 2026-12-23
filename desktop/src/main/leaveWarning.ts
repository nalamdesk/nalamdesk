import { BrowserWindow, dialog } from 'electron';

/**
 * A page with unsaved text refuses to unload. Electron shows nothing for that
 * by itself, so without this the window would silently refuse to close.
 */
export function askBeforeLosingText(window: BrowserWindow): void {
    window.webContents.on('will-prevent-unload', (event) => {
        const choice = dialog.showMessageBoxSync(window, {
            type: 'warning',
            buttons: ['Stay', 'Leave'],
            defaultId: 0,
            cancelId: 0,
            message: 'Leave without saving?',
            detail: 'The changes on this screen are not saved.'
        });
        // Preventing this event lets the unload go ahead.
        if (choice === 1) event.preventDefault();
    });
}
