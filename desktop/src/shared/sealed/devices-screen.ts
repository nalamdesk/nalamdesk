/**
 * What the screens' Devices page asks of the sealed records. Only types: the
 * ordinary app carries none of the code behind them.
 */

export interface SealedDeviceRow {
    device: string;
    /** What staff call it, where they have given it a name. */
    name: string | null;
    self: boolean;
    /** The day it last had the records open, as 2026-12-28. Null until that is known. */
    lastUsed: string | null;
    /** Not yet known to have followed the last removal of a device or recovery code. */
    behind: boolean;
}

export interface SealedDevicesView {
    organisation: string;
    devices: SealedDeviceRow[];
    /** How many recovery codes still work. */
    recoveryCodes: number;
    /** Whether the root user is asking: only they make new codes. */
    root: boolean;
    /** New codes made on this device that nobody has yet said are saved. */
    newCodes?: string[];
    /** For support: the service's number for the organisation, and where this device has got to. */
    support: { clinic: string; save: number; check: string };
}

/** A new device that is asking to be let in. */
export interface WaitingDevice {
    request: string;
    device: string;
}

/** Whether this browser is woken to answer ABDM while NalamDesk is closed on every device. */
export type WakingState = 'on' | 'off' | 'blocked' | 'unsupported' | 'unpaired';

export interface Waking {
    state(): Promise<WakingState>;
    turnOn(): Promise<void>;
    turnOff(): Promise<void>;
}

export interface SealedSettings {
    waking: Waking;
    organisation(): Promise<string>;
    devices(): Promise<SealedDevicesView>;
    rename(device: string, name: string): Promise<void>;
    remove(device: string): Promise<void>;
    waiting(): Promise<WaitingDevice[]>;
    /** Takes a request up. Its number comes once the new device answers. */
    review(request: string): Promise<void>;
    number(request: string): Promise<string | null>;
    allow(request: string, name: string): Promise<{ unnamed?: string }>;
    refuse(request: string): Promise<void>;
    newRecoveryCodes(password: string): Promise<void>;
    codesSaved(): Promise<void>;
    exportRecords(password: string): Promise<Uint8Array>;
    accessLog(): Promise<string>;
}
