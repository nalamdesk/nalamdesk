/**
 * What lets the clinic computer's work go on with no one at it: an icon in the
 * tray instead of a window, kept awake while on, and started at login. No
 * Electron imports, so that plain Node can test it.
 */
export interface UnattendedPorts {
    /** Shows the icon; returns what removes it. */
    tray(): () => void;
    /** Keeps the computer awake; returns what lets it sleep again. */
    stayAwake(): () => void;
    openAtLogin(on: boolean): void;
}

export function unattended(ports: UnattendedPorts) {
    let release: (() => void) | null = null;
    return {
        /** While true, closing the window leaves the app running. */
        get on() {
            return release !== null;
        },
        /** On while this computer is a clinic computer; off once it is not. */
        hold(on: boolean) {
            if (on !== (release !== null)) {
                if (on) {
                    const removeTray = ports.tray();
                    // Still undone if the computer cannot be kept awake.
                    release = removeTray;
                    const sleep = ports.stayAwake();
                    release = () => {
                        removeTray();
                        sleep();
                    };
                } else {
                    const undo = release!;
                    release = null;
                    undo();
                }
            }
            ports.openAtLogin(on);
        }
    };
}
