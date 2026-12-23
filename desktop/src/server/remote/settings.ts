// Whether remote access is on, and through which relay. Kept in the data
// folder, not the database: a backup restored on another computer starts with
// it off, and the installation ID names this copy of the clinic to the relay.

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseRelayAddress } from './relay-address';

export interface RemoteAccessSettings {
    on: boolean;
    address: string;
    installationId: string;
    /** Who last turned it on or off, for the server's audit log. */
    changedBy?: string;
    /** An admin said this computer replaces the one that holds the clinic's name. */
    move: boolean;
}

/** What the running server last reported, for `remote-access status`. */
export interface RemoteAccessState {
    on: boolean;
    address: string | null;
    name: string | null;
    state: 'off' | 'connecting' | 'connected' | 'refused' | 'unreachable';
    reason?: string;
    updatedAt: number;
}

const SETTINGS_FILE = 'remote-access.json';
const STATE_FILE = 'remote-access-state.json';

function readJson(file: string): any {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
        return null;
    }
}

function writeJson(file: string, value: unknown): void {
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
    fs.renameSync(temp, file);
}

/** Null when remote access was never turned on, or the file is unusable. */
export function readSettings(dataDir: string): RemoteAccessSettings | null {
    const parsed = readJson(path.join(dataDir, SETTINGS_FILE));
    if (typeof parsed?.address !== 'string' || !/^[0-9a-f]{32}$/.test(parsed.installationId)) return null;
    const changedBy = typeof parsed.changedBy === 'string' ? parsed.changedBy.slice(0, 200) : undefined;
    return { on: parsed.on === true, address: parsed.address, installationId: parsed.installationId, changedBy, move: parsed.move === true };
}

export function turnOn(dataDir: string, address: string, changedBy?: string, move = false): void {
    if (!parseRelayAddress(address)) {
        throw new Error('That is not a relay address. It looks like relay.example.org#<43 characters>.');
    }
    const installationId = readSettings(dataDir)?.installationId ?? crypto.randomBytes(16).toString('hex');
    writeJson(path.join(dataDir, SETTINGS_FILE), { on: true, address: address.trim(), installationId, changedBy, move });
}

/** The relay took the move, so later connections no longer ask for it. */
export function moveDone(dataDir: string): void {
    const current = readSettings(dataDir);
    if (current?.move) writeJson(path.join(dataDir, SETTINGS_FILE), { ...current, move: false });
}

export function turnOff(dataDir: string, changedBy?: string): void {
    const current = readSettings(dataDir);
    if (current) writeJson(path.join(dataDir, SETTINGS_FILE), { ...current, on: false, changedBy, move: false });
}

export function readState(dataDir: string): RemoteAccessState | null {
    return readJson(path.join(dataDir, STATE_FILE));
}

export function writeState(dataDir: string, state: RemoteAccessState): void {
    writeJson(path.join(dataDir, STATE_FILE), state);
}
