// Which release this server runs, which one it can move to, and an admin's
// choice of when (#upgrades).
//
// A hosted clinic's server never touches Docker, the host or AWS. The host
// writes what it offers to a file the server can only read
// (NALAMDESK_VERSION_STATUS_FILE); the server writes an admin's choice to a
// file in its own data folder, which the host reads and checks.
//
// A self-hosted server asks nalamdesk.com once a day for the newest release.
// The request carries nothing about the clinic, and can be turned off.

import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
    AvailableVersion, ServerInstall, ServerVersionStatus, VersionResult
} from '../../shared/server-version';
import type { ClinicMethod, MethodUser } from './clinicMethods';

export const UPGRADE_REQUEST_FILE = 'upgrade-request.json';
export const CHECK_OFF_FILE = 'update-check.off';

const LATEST_URL = 'https://nalamdesk.com/updates/desktop/latest-linux.yml';
const SECURITY_URL = 'https://nalamdesk.com/updates/security-releases.json';
const NOTES_URL = 'https://github.com/nalamdesk/nalamdesk/releases/tag/v';
const CHECK_EVERY_MS = 24 * 60 * 60_000;
const CHECK_TIMEOUT_MS = 10_000;
/** How far ahead an upgrade may be scheduled when there is no deadline. */
const MAX_AHEAD_MS = 90 * 24 * 60 * 60_000;
/** A chosen time this far in the past still means "now" (clock differences). */
const PAST_GRACE_MS = 10 * 60_000;

const PLAIN_VERSION = /^\d+\.\d+\.\d+$/;

/** Compares x.y.z numbers; a version that is not one is older than every one. */
export function compareVersions(a: string, b: string): number {
    const parts = (v: string) => (PLAIN_VERSION.test(v.split('-')[0]) ? v.split('-')[0].split('.').map(Number) : [-1, -1, -1]);
    const [x, y] = [parts(a), parts(b)];
    for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
    return 0;
}

function plain(value: unknown): string | null {
    const text = typeof value === 'string' ? value.replace(/^v/, '') : '';
    return PLAIN_VERSION.test(text) ? text : null;
}

function isoTime(value: unknown): string | null {
    return typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : null;
}

function readJson(file: string): any {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
        return null;
    }
}

export interface ServerVersionOptions {
    current: string;
    dataDir: string;
    env?: NodeJS.ProcessEnv;
    audit(action: string, userId: number, details: string): void;
    fetch?: typeof fetch;
    now?: () => number;
    install?: ServerInstall;
}

export function detectInstall(platform = process.platform, inDocker = fs.existsSync('/.dockerenv')): ServerInstall {
    if (platform === 'win32') return 'windows';
    return inDocker ? 'docker' : 'deb';
}

export class ServerVersionService {
    private readonly env: NodeJS.ProcessEnv;
    private readonly fetch: typeof fetch;
    private readonly now: () => number;
    private readonly statusFile: string | null;
    private latest: string | null = null;
    private securityReleases: string[] = [];
    private checkedAt: number | null = null;
    private timer: NodeJS.Timeout | null = null;

    constructor(private readonly options: ServerVersionOptions) {
        this.env = options.env ?? process.env;
        this.fetch = options.fetch ?? fetch;
        this.now = options.now ?? Date.now;
        this.statusFile = this.env['NALAMDESK_VERSION_STATUS_FILE'] || null;
    }

    get hosted(): boolean {
        return !!this.statusFile;
    }

    private get checkLocked(): boolean {
        return String(this.env['NALAMDESK_UPDATE_CHECK'] ?? '').toLowerCase() === 'off';
    }

    private get checkEnabled(): boolean {
        return !this.hosted && !this.checkLocked && !fs.existsSync(path.join(this.options.dataDir, CHECK_OFF_FILE));
    }

    /** Starts the daily check. Does nothing on a hosted server. */
    start(): void {
        if (this.hosted || this.timer) return;
        this.timer = setInterval(() => void this.check(), CHECK_EVERY_MS);
        this.timer.unref?.();
        void this.check();
    }

    stop(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
    }

    /** Asks for the newest release. A server with no internet just keeps what it knew. */
    async check(): Promise<void> {
        if (!this.checkEnabled) return;
        const get = async (url: string) => {
            const response = await this.fetch(url, { signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
            if (!response.ok) throw new Error(`${response.status}`);
            return response.text();
        };
        try {
            const latest = plain(/^version:\s*['"]?([0-9.]+)/m.exec(await get(LATEST_URL))?.[1]);
            if (!latest) return;
            this.latest = latest;
            this.checkedAt = this.now();
        } catch {
            return;
        }
        try {
            const listed: unknown = JSON.parse(await get(SECURITY_URL))?.versions;
            this.securityReleases = Array.isArray(listed) ? listed.map(plain).filter((v): v is string => !!v) : [];
        } catch { /* the release is still shown, unmarked */ }
    }

    status(): ServerVersionStatus {
        const current = this.options.current;
        const base: ServerVersionStatus = {
            current,
            hosting: this.hosted ? 'hosted' : 'self',
            available: null,
            scheduled: null,
            last: null,
            install: null,
            checkEnabled: false,
            checkLocked: false,
            checkedAt: null
        };
        if (this.hosted) {
            const file = readJson(this.statusFile!);
            const available = this.offered(file?.available, current);
            const request = this.request();
            return {
                ...base,
                available,
                // One that the host has already carried out, or passed by, is not shown.
                scheduled: request && compareVersions(request.version, current) > 0 ? request : null,
                last: this.result(file?.last)
            };
        }
        const enabled = this.checkEnabled;
        const newer = enabled && this.latest && compareVersions(this.latest, current) > 0 ? this.latest : null;
        return {
            ...base,
            available: newer ? {
                version: newer,
                notes: null,
                notesUrl: `${NOTES_URL}${newer}`,
                security: this.securityReleases.some((v) => compareVersions(v, current) > 0 && compareVersions(v, newer) <= 0),
                deadline: null
            } : null,
            install: this.options.install ?? detectInstall(),
            checkEnabled: enabled,
            checkLocked: this.checkLocked,
            checkedAt: enabled && this.checkedAt ? new Date(this.checkedAt).toISOString() : null
        };
    }

    /** An admin's choice of when a hosted clinic moves to the offered release. */
    requestUpgrade(input: { version?: unknown; at?: unknown }, user: MethodUser): ServerVersionStatus {
        if (!this.hosted) throw new Error('Upgrade this server where it is installed.');
        const offered = this.status().available;
        if (!offered || plain(input.version) !== offered.version) {
            throw new Error('That version is not offered to this clinic. Reload and try again.');
        }
        const now = this.now();
        const chosen = input.at === undefined || input.at === null || input.at === '' ? now : Date.parse(String(input.at));
        if (Number.isNaN(chosen)) throw new Error('Choose a day and time.');
        if (chosen < now - PAST_GRACE_MS) throw new Error('Choose a time that has not passed.');
        const at = Math.max(chosen, now);
        const deadline = offered.deadline ? Date.parse(offered.deadline) : null;
        if (at > now && at > (deadline ?? now + MAX_AHEAD_MS)) {
            throw new Error(deadline ? 'Choose a time before the deadline.' : 'Choose a time within 90 days.');
        }
        // Whole seconds: the host reads exactly this form.
        const request = { version: `v${offered.version}`, at: new Date(at).toISOString().replace(/\.\d{3}Z$/, 'Z') };
        const file = path.join(this.options.dataDir, UPGRADE_REQUEST_FILE);
        fs.writeFileSync(`${file}.new`, JSON.stringify(request), { mode: 0o600 });
        fs.renameSync(`${file}.new`, file);
        this.options.audit('SERVER_UPGRADE_REQUEST', user.id,
            `Asked to upgrade the server to ${offered.version} at ${request.at}`);
        return this.status();
    }

    cancelUpgrade(user: MethodUser): ServerVersionStatus {
        const request = this.request();
        if (request) {
            fs.rmSync(path.join(this.options.dataDir, UPGRADE_REQUEST_FILE), { force: true });
            this.options.audit('SERVER_UPGRADE_CANCEL', user.id, `Cancelled the upgrade to ${request.version}`);
        }
        return this.status();
    }

    async setCheckEnabled(enabled: boolean, user: MethodUser): Promise<ServerVersionStatus> {
        if (this.hosted) throw new Error('This server is upgraded by NalamDesk.');
        if (this.checkLocked) throw new Error('The check is turned off where the server is installed (NALAMDESK_UPDATE_CHECK).');
        const marker = path.join(this.options.dataDir, CHECK_OFF_FILE);
        if (enabled) fs.rmSync(marker, { force: true });
        else fs.writeFileSync(marker, '', { mode: 0o600 });
        this.options.audit('SERVER_UPDATE_CHECK', user.id, `Turned the daily release check ${enabled ? 'on' : 'off'}`);
        if (enabled) await this.check();
        return this.status();
    }

    private request(): { version: string; at: string } | null {
        const body = readJson(path.join(this.options.dataDir, UPGRADE_REQUEST_FILE));
        const version = plain(body?.version);
        const at = isoTime(body?.at);
        return version && at ? { version, at } : null;
    }

    private offered(value: any, current: string): AvailableVersion | null {
        const version = plain(value?.version);
        if (!version || compareVersions(version, current) <= 0) return null;
        return {
            version,
            notes: typeof value.notes === 'string' ? value.notes : null,
            notesUrl: null,
            security: value.security === true,
            deadline: isoTime(value.deadline)
        };
    }

    private result(value: any): VersionResult | null {
        const version = plain(value?.version);
        const at = isoTime(value?.at);
        const outcome = value?.outcome;
        if (!version || !at || !['changed', 'returned', 'failed'].includes(outcome)) return null;
        return { version, outcome, at };
    }
}

export function createVersionMethods(service: ServerVersionService): Record<string, ClinicMethod> {
    const input = (args: unknown[]) => (args[0] && typeof args[0] === 'object' ? args[0] as Record<string, unknown> : {});
    return {
        serverVersionStatus: { access: 'admin', run: () => service.status() },
        serverUpgradeRequest: { access: 'admin', run: (args, user) => service.requestUpgrade(input(args), user) },
        serverUpgradeCancel: { access: 'admin', run: (_args, user) => service.cancelUpgrade(user) },
        serverUpdateCheckSet: {
            access: 'admin',
            selfFenced: true,
            run: (args, user) => service.setCheckEnabled(input(args)['enabled'] === true, user)
        }
    };
}
