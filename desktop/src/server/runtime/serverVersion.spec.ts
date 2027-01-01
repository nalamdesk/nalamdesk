import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assertMethodAccess } from './clinicMethods';
import {
    CHECK_OFF_FILE, compareVersions, createVersionMethods, detectInstall, ServerVersionService, UPGRADE_REQUEST_FILE,
    type ServerVersionOptions
} from './serverVersion';

const NOW = Date.parse('2026-12-20T10:00:00Z');
const DAY = 24 * 60 * 60_000;
const ADMIN = { id: 7, role: 'admin' };

let dir: string;
let audits: string[];

const statusFile = () => path.join(dir, 'version.json');
const requestFile = () => path.join(dir, UPGRADE_REQUEST_FILE);
const hostSays = (value: unknown) => fs.writeFileSync(statusFile(), JSON.stringify(value));
const offer = { version: '0.0.17', notes: 'Faster search.', security: false, deadline: '2027-01-10T00:00:00Z' };

function service(options: Partial<ServerVersionOptions> = {}) {
    return new ServerVersionService({
        current: '0.0.16',
        dataDir: dir,
        env: {},
        now: () => NOW,
        install: 'docker',
        audit: (action, userId, details) => audits.push(`${action} #${userId} ${details}`),
        fetch: vi.fn(async () => { throw new Error('offline'); }) as never,
        ...options
    });
}
const hosted = () => service({ env: { NALAMDESK_VERSION_STATUS_FILE: statusFile() } });

function releases(latest: string, security: string[] = []) {
    return vi.fn(async (url: string) => new Response(
        url.endsWith('.yml') ? `version: ${latest}\nfiles: []\n` : JSON.stringify({ versions: security })
    )) as never;
}

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nd-version-'));
    audits = [];
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('compareVersions', () => {
    it('compares numbers, not text', () => {
        expect(compareVersions('0.0.10', '0.0.9')).toBeGreaterThan(0);
        expect(compareVersions('1.0.0', '0.9.9')).toBeGreaterThan(0);
        expect(compareVersions('0.0.16', '0.0.16')).toBe(0);
        expect(compareVersions('unknown', '0.0.1')).toBeLessThan(0);
    });
});

describe('who may see and change the version', () => {
    it('is for admins only', () => {
        for (const method of Object.values(createVersionMethods(service()))) {
            expect(() => assertMethodAccess(method.access, { id: 1, role: 'receptionist' })).toThrow('Forbidden');
            expect(() => assertMethodAccess(method.access, { id: 1, role: 'doctor' })).toThrow('Forbidden');
            expect(() => assertMethodAccess(method.access, ADMIN)).not.toThrow();
        }
    });
});

describe('a hosted clinic', () => {
    it('shows what the host offers', () => {
        hostSays({ current: '0.0.16', available: offer, last: { version: '0.0.16', outcome: 'changed', at: '2026-12-01T20:30:00Z' } });
        expect(hosted().status()).toMatchObject({
            current: '0.0.16',
            hosting: 'hosted',
            available: { ...offer, notesUrl: null },
            scheduled: null,
            last: { version: '0.0.16', outcome: 'changed' },
            install: null
        });
    });

    it('offers nothing it already runs, and survives a missing or broken file', () => {
        expect(hosted().status()).toMatchObject({ available: null, last: null });
        fs.writeFileSync(statusFile(), '{ not json');
        expect(hosted().status().available).toBeNull();
        hostSays({ available: { ...offer, version: '0.0.16' }, last: { version: 'x', outcome: 'exploded', at: 'never' } });
        expect(hosted().status()).toMatchObject({ available: null, last: null });
    });

    it('writes the chosen time where the host reads it, and records who asked', () => {
        hostSays({ available: offer });
        const status = hosted().requestUpgrade({ version: '0.0.17', at: '2026-12-21T20:30:00.000Z' }, ADMIN);
        expect(JSON.parse(fs.readFileSync(requestFile(), 'utf8'))).toEqual({ version: 'v0.0.17', at: '2026-12-21T20:30:00Z' });
        expect(status.scheduled).toEqual({ version: '0.0.17', at: '2026-12-21T20:30:00Z' });
        expect(audits).toEqual(['SERVER_UPGRADE_REQUEST #7 Asked to upgrade the server to 0.0.17 at 2026-12-21T20:30:00Z']);
    });

    it('takes no time to mean now', () => {
        hostSays({ available: offer });
        hosted().requestUpgrade({ version: '0.0.17' }, ADMIN);
        expect(JSON.parse(fs.readFileSync(requestFile(), 'utf8')).at).toBe('2026-12-20T10:00:00Z');
    });

    it.each([
        ['a version that is not offered', { version: '0.0.18' }, /not offered/],
        ['no version', {}, /not offered/],
        ['a time that is not one', { version: '0.0.17', at: 'soon' }, /day and time/],
        ['a time that has passed', { version: '0.0.17', at: '2026-12-19T10:00:00Z' }, /not passed/],
        ['a time after the deadline', { version: '0.0.17', at: '2027-01-11T00:00:00Z' }, /before the deadline/]
    ])('refuses %s', (_name, input, message) => {
        hostSays({ available: offer });
        expect(() => hosted().requestUpgrade(input, ADMIN)).toThrow(message);
        expect(fs.existsSync(requestFile())).toBe(false);
        expect(audits).toEqual([]);
    });

    it('still upgrades now when the deadline has passed', () => {
        hostSays({ available: { ...offer, deadline: '2026-12-01T00:00:00Z' } });
        expect(hosted().requestUpgrade({ version: '0.0.17' }, ADMIN).scheduled).not.toBeNull();
    });

    it('limits how far ahead an upgrade without a deadline is scheduled', () => {
        hostSays({ available: { ...offer, deadline: null } });
        const at = new Date(NOW + 91 * DAY).toISOString();
        expect(() => hosted().requestUpgrade({ version: '0.0.17', at }, ADMIN)).toThrow(/90 days/);
    });

    it('cancels a scheduled upgrade', () => {
        hostSays({ available: offer });
        const clinic = hosted();
        clinic.requestUpgrade({ version: '0.0.17', at: '2026-12-22T00:00:00Z' }, ADMIN);
        expect(clinic.cancelUpgrade(ADMIN).scheduled).toBeNull();
        expect(fs.existsSync(requestFile())).toBe(false);
        expect(audits.at(-1)).toBe('SERVER_UPGRADE_CANCEL #7 Cancelled the upgrade to 0.0.17');
        clinic.cancelUpgrade(ADMIN);
        expect(audits).toHaveLength(2);
    });

    it('never asks nalamdesk.com', async () => {
        const fetch = releases('0.0.99');
        const clinic = service({ env: { NALAMDESK_VERSION_STATUS_FILE: statusFile() }, fetch });
        clinic.start();
        await clinic.check();
        clinic.stop();
        expect(fetch).not.toHaveBeenCalled();
        await expect(clinic.setCheckEnabled(true, ADMIN)).rejects.toThrow('upgraded by NalamDesk');
    });
});

describe('a self-hosted server', () => {
    it('shows a newer release and marks a security fix', async () => {
        const server = service({ fetch: releases('0.0.18', ['0.0.17']) });
        await server.check();
        expect(server.status()).toMatchObject({
            hosting: 'self',
            install: 'docker',
            checkEnabled: true,
            checkedAt: new Date(NOW).toISOString(),
            available: {
                version: '0.0.18', security: true, deadline: null,
                notesUrl: 'https://github.com/nalamdesk/nalamdesk/releases/tag/v0.0.18'
            }
        });
    });

    it('does not mark a fix it already has', async () => {
        const server = service({ fetch: releases('0.0.18', ['0.0.16', '0.0.19']) });
        await server.check();
        expect(server.status().available).toMatchObject({ security: false });
    });

    it('shows nothing when it is up to date, and keeps quiet when offline', async () => {
        const current = service({ fetch: releases('0.0.16') });
        await current.check();
        expect(current.status().available).toBeNull();
        const offline = service();
        await offline.check();
        expect(offline.status()).toMatchObject({ available: null, checkedAt: null });
    });

    it('asks with nothing that says which clinic this is', async () => {
        const fetch = releases('0.0.17');
        await service({ fetch }).check();
        for (const [url, init] of (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls) {
            expect(url).not.toContain('?');
            expect(Object.keys(init)).toEqual(['signal']);
        }
    });

    it('can turn the check off, and stays off after a restart', async () => {
        const fetch = releases('0.0.17');
        const server = service({ fetch });
        const off = await server.setCheckEnabled(false, ADMIN);
        expect(off).toMatchObject({ checkEnabled: false, available: null });
        expect(fs.existsSync(path.join(dir, CHECK_OFF_FILE))).toBe(true);
        const restarted = service({ fetch });
        await restarted.check();
        expect(fetch).not.toHaveBeenCalled();
        expect((await restarted.setCheckEnabled(true, ADMIN)).available?.version).toBe('0.0.17');
        expect(audits).toEqual([
            'SERVER_UPDATE_CHECK #7 Turned the daily release check off',
            'SERVER_UPDATE_CHECK #7 Turned the daily release check on'
        ]);
    });

    it('obeys NALAMDESK_UPDATE_CHECK=off', async () => {
        const fetch = releases('0.0.17');
        const server = service({ env: { NALAMDESK_UPDATE_CHECK: 'off' }, fetch });
        await server.check();
        expect(fetch).not.toHaveBeenCalled();
        expect(server.status()).toMatchObject({ checkEnabled: false, checkLocked: true });
        await expect(server.setCheckEnabled(true, ADMIN)).rejects.toThrow('NALAMDESK_UPDATE_CHECK');
    });

    it('is upgraded where it is installed, not from the card', () => {
        expect(() => service().requestUpgrade({ version: '0.0.17' }, ADMIN)).toThrow('where it is installed');
    });

    it('knows how it was installed', () => {
        expect(detectInstall('win32', false)).toBe('windows');
        expect(detectInstall('linux', true)).toBe('docker');
        expect(detectInstall('linux', false)).toBe('deb');
    });
});
