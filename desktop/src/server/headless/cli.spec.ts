import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { DeviceKeyStore } from '../../main/services/DeviceKeyStore';
import type { KeySlotSummary } from '../../main/services/SecurityService';
import { consoleActor, handDataDirToServiceOwner, parseArgs, runCli, type CliDatabase, type CliDeps, type CliIO, type CliJoinedDevice, type CliVault } from './cli';
import { readSettings } from '../remote/settings';

/** A vault that records what the CLI asked of it; slots carry their store. */
class FakeVault implements CliVault {
    static state = { setup: false, slots: [] as { id: string; provider: string; label?: string; store: DeviceKeyStore }[], pending: null as string | null };
    unlockedWith: string | null = null;
    constructor(readonly store: DeviceKeyStore) { }
    isSetup() { return { isSetup: FakeVault.state.setup, vaultState: FakeVault.state.setup ? 'ready' : 'not-setup' }; }
    reconcileProvisioning() { }
    async initializeDevice() {
        const probe = Buffer.from('probe');
        for (const slot of FakeVault.state.slots) {
            try {
                if (slot.store.unprotect(this.store.protect(probe)).equals(probe) && slot.provider === this.store.status().provider) {
                    this.unlockedWith = slot.id;
                    return {};
                }
            } catch { /* next slot */ }
        }
        throw new Error('DEVICE_UNLOCK_FAILED');
    }
    getDb() { return { open: true }; }
    closeDb() { this.unlockedWith = null; }
    listKeySlots(): KeySlotSummary[] {
        return [
            ...FakeVault.state.slots.map((slot, index) => ({
                id: slot.id, provider: slot.provider, ...(slot.label ? { label: slot.label } : {}),
                kind: index === 0 ? 'primary' as const : 'slot' as const,
                removable: FakeVault.state.slots.length > 1, unlockedWith: slot.id === this.unlockedWith
            })),
            { id: 'recovery', provider: 'recovery-code', kind: 'recovery', removable: false, unlockedWith: false }
        ];
    }
    addKeySlot(store: DeviceKeyStore, label?: string) {
        const id = `slot${FakeVault.state.slots.length}`.padEnd(16, '0');
        FakeVault.state.slots.push({ id, provider: store.status().provider, label, store });
        return this.listKeySlots().find((slot) => slot.id === id)!;
    }
    removeKeySlot(id: string) {
        if (id === 'recovery') throw new Error('RECOVERY_SLOT_REQUIRED');
        FakeVault.state.slots = FakeVault.state.slots.filter((slot) => slot.id !== id);
    }
    async regenerateRecoveryCode() { return (FakeVault.state.pending = 'CCCC-DDDD'); }
    getPendingRecoveryCode() { return FakeVault.state.pending; }
    acknowledgePendingRecoveryCode(code: string) {
        if (code !== FakeVault.state.pending) throw new Error('INVALID_RECOVERY_ACK');
        FakeVault.state.pending = null;
    }
}

function makeIo(env: NodeJS.ProcessEnv, answers: string[] = [], interactive = false) {
    const out: string[] = [];
    const err: string[] = [];
    const io: CliIO = {
        out: (line) => out.push(line),
        err: (line) => err.push(line),
        interactive,
        prompt: vi.fn(async () => {
            if (!answers.length) throw new Error('unexpected prompt');
            return answers.shift()!;
        }),
        env
    };
    return { io, out, err };
}

describe('nalamdesk-server CLI', () => {
    let directory: string;
    let env: NodeJS.ProcessEnv;
    let audits: string[];
    let started: { port: number; closed: boolean } | null;
    let deps: CliDeps;
    // Real SQLite locking. The server's own SQLite is built for another ABI here.
    const openLock = (file: string) => new (process.getBuiltinModule('node:sqlite').DatabaseSync)(file);
    let backupCalls: { created: string[]; restored: Array<[string, string]>; restoreError: Error | null };
    let devices: CliJoinedDevice[];
    let joinCodes: { deviceName?: string | null; ttlMs: number }[];
    let demoDoctors: { username: string; password: string }[];
    let cloudCalls: string[];
    let keysReplaced: number;

    beforeEach(() => {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nalamdesk-cli-'));
        env = { NALAMDESK_DATA_DIR: path.join(directory, 'data'), NALAMDESK_PORT: '3999' };
        FakeVault.state = { setup: false, slots: [], pending: null };
        audits = [];
        started = null;
        backupCalls = { created: [], restored: [], restoreError: null };
        devices = [];
        joinCodes = [];
        demoDoctors = [];
        cloudCalls = [];
        keysReplaced = 0;
        const cloudStatus = (enabled: boolean) => ({
            available: true, enabled, status: enabled ? 'pending' as const : null, needs: null,
            clinicName: null, phone: null, lastUploadAt: null, lastError: null
        });
        const database = (): CliDatabase => ({
            setDb: () => { },
            migrate: async () => { },
            logAudit: (action, _t, _r, _u, details) => { audits.push(`${action}: ${details}`); },
            seedPublicDemo: async (doctor) => { demoDoctors.push(doctor); }
        });
        deps = {
            openLockDatabase: openLock,
            createVault: (store) => new FakeVault(store),
            createDatabase: database,
            provision: async (vault) => {
                FakeVault.state.setup = true;
                FakeVault.state.slots.push({ id: 'primary', provider: (vault as FakeVault).store.status().provider, store: (vault as FakeVault).store });
                FakeVault.state.pending = 'AAAA-BBBB';
                return 'AAAA-BBBB';
            },
            importBackup: async (vault, _d, _backup, code) => {
                if (code !== 'RCVR-CODE') throw new Error('INVALID_RECOVERY_CODE');
                FakeVault.state.setup = true;
                FakeVault.state.slots.push({ id: 'primary', provider: (vault as FakeVault).store.status().provider, store: (vault as FakeVault).store });
            },
            startServer: async (_v, _d, _s, config) => {
                started = { port: config.port, closed: false };
                return { close: async () => { started!.closed = true; } };
            },
            createBackups: () => ({
                createBackupBundle: async (destination) => {
                    backupCalls.created.push(destination);
                    return destination;
                },
                restoreLocalBackup: async (bundle, code) => {
                    // The run lock is held for the whole restore.
                    expect(fs.readFileSync(path.join(directory, 'data', 'server.pid'), 'utf8')).toBe(`${process.pid}\nos-lock\n`);
                    if (backupCalls.restoreError) throw backupCalls.restoreError;
                    backupCalls.restored.push([bundle, code]);
                    return { preRestoreSnapshot: '/snap.ndbackup' };
                }
            }),
            waitForShutdown: async () => { },
            createCloudBackup: (vault) => ({
                status: () => cloudStatus(false),
                refresh: async () => cloudStatus(true),
                enable: async (input) => {
                    cloudCalls.push(`enable ${input.recoveryCode} ${input.clinicName} ${input.phone} ${vault ? 'open' : 'no vault'}`);
                    return cloudStatus(true);
                },
                disable: () => { cloudCalls.push('disable'); return cloudStatus(false); },
                addRecoveryCode: async (code) => { cloudCalls.push(`add ${code}`); },
                listCopies: async (code) => {
                    cloudCalls.push(`list ${code} ${vault ? 'open' : 'no vault'}`);
                    return [{ versionId: 'v2', bytes: 2048, uploadedAt: Date.UTC(2026, 11, 2) }, { versionId: 'v1', bytes: 1024, uploadedAt: Date.UTC(2026, 11, 1) }];
                },
                download: async (_code, versionId, destination) => {
                    cloudCalls.push(`download ${versionId}`);
                    fs.writeFileSync(destination, 'bundle');
                }
            }),
            replaceKeys: () => { keysReplaced++; },
            createDeviceAdmin: () => ({
                issueJoinLink: () => { throw new Error('Remote access is off.'); },
                issueJoinCode: (input) => {
                    joinCodes.push(input);
                    return { code: 'ND1-ABCD-EFGH', expiresAt: Date.UTC(2026, 10, 1, 12, 0), deviceName: input.deviceName ?? null, pin: 'It pins the self-signed certificate (SHA-256 abc).' };
                },
                listDevices: () => devices,
                revokeDevice: (id) => {
                    const device = devices.find((d) => d.id === id && !d.revokedAt);
                    if (device) device.revokedAt = Date.UTC(2026, 10, 1, 13, 0);
                    return !!device;
                }
            })
        };
    });
    afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

    it('records a version change in the clinic\'s audit log', async () => {
        const { io } = makeIo(env);
        expect(await runCli(['init', '--clinic-name', 'Asha Clinic'], makeIo({ ...env, NALAMDESK_ADMIN_PASSWORD: 'a-strong-admin-password' }).io, deps)).toBe(0);
        audits.length = 0;
        expect(await runCli(['note-upgrade', '--from', '0.0.15', '--to', '0.0.16', '--outcome', 'changed'], io, deps)).toBe(0);
        expect(await runCli(['note-upgrade', '--from', '0.0.16', '--to', '0.0.17', '--outcome', 'returned'], io, deps)).toBe(0);
        expect(audits).toEqual([
            expect.stringMatching(/^SERVER_UPGRADE: Server version changed from 0\.0\.15 to 0\.0\.16, by .+ on .+$/),
            expect.stringMatching(/^SERVER_UPGRADE: Server upgrade from 0\.0\.16 to 0\.0\.17 failed; the server and its data were returned to 0\.0\.16, by /)
        ]);
    });

    it('writes nothing for a version change it does not understand', async () => {
        for (const args of [['--from', '0.0.15', '--to', 'latest', '--outcome', 'changed'], ['--from', '0.0.15', '--to', '0.0.16', '--outcome', 'ok'], []]) {
            expect(await runCli(['note-upgrade', ...args], makeIo(env).io, deps), args.join(' ')).toBe(2);
        }
        expect(audits).toEqual([]);
    });

    const initialise = async () => {
        expect(await runCli(['init'], makeIo({ ...env, NALAMDESK_ADMIN_PASSWORD: 'a-strong-admin-password' }).io, deps)).toBe(0);
        audits.length = 0;
    };

    it('turns cloud backup on with the recovery code, and off', async () => {
        await initialise();
        const enable = ['cloud-backup', 'enable', '--clinic-name', 'Asha Clinic', '--phone', '+91 90000 00001'];
        const { io, out } = makeIo({ ...env, NALAMDESK_RECOVERY_CODE: 'aaaa-bbbb' });
        expect(await runCli(enable, io, deps)).toBe(0);
        expect(out.join('\n')).toContain('waiting for NalamDesk to approve');
        expect(await runCli(['cloud-backup', 'disable'], makeIo(env).io, deps)).toBe(0);
        expect(cloudCalls).toEqual(['enable AAAA-BBBB Asha Clinic +91 90000 00001 open', 'disable']);
        expect(audits).toEqual([expect.stringMatching(/^CLOUD_BACKUP_ON: /), expect.stringMatching(/^CLOUD_BACKUP_OFF: /)]);
        expect(await runCli(['cloud-backup', 'enable'], makeIo(env).io, deps)).toBe(2);
    });

    it('downloads a stored copy with only the recovery code, without a vault', async () => {
        const destination = path.join(directory, 'copy.ndbackup');
        const { io, out } = makeIo({ ...env, NALAMDESK_RECOVERY_CODE: 'AAAA-BBBB' });
        expect(await runCli(['cloud-backup', 'download', '--copy', '2', '--out', destination], io, deps)).toBe(0);
        expect(cloudCalls).toEqual(['list AAAA-BBBB no vault', 'download v1']);
        expect(out.join('\n')).toContain('nalamdesk-server import');
        expect(await runCli(['cloud-backup', 'download', '--out', destination], makeIo(env).io, deps)).toBe(1);
    });

    it('makes a new recovery code and gives it to cloud backup once confirmed', async () => {
        await initialise();
        FakeVault.state.pending = null;
        const { io, out } = makeIo(env, ['cccc-dddd'], true);
        expect(await runCli(['recovery', 'new'], io, deps)).toBe(0);
        expect(out.join('\n')).toContain('New recovery code:  CCCC-DDDD');
        expect(cloudCalls).toEqual(['add CCCC-DDDD']);
        expect(audits).toEqual([expect.stringMatching(/^RECOVERY_CODE_NEW: /)]);
    });

    it('start with no stored key leaves the vault closed, and other commands cannot open it', async () => {
        const clinic = { ...env, NALAMDESK_KEY_PROVIDER: 'clinic' };
        fs.mkdirSync(path.join(directory, 'data'), { recursive: true });
        const empty = makeIo(clinic);
        expect(await runCli(['start'], empty.io, deps)).toBe(1);
        expect(empty.err.join()).toMatch(/no vault yet/);

        await initialise();
        const initializeDevice = vi.spyOn(FakeVault.prototype, 'initializeDevice');
        const { io, out, err } = makeIo(clinic);
        expect(await runCli(['start'], io, deps)).toBe(0);
        expect(started).toEqual({ port: 3999, closed: true });
        expect(out.join('\n')).toMatch(/Locked: this server stores no key/);
        expect(initializeDevice).not.toHaveBeenCalled();
        // The unconfirmed recovery code cannot be read from a locked vault.
        expect(err).toEqual([]);

        for (const command of [['key', 'list'], ['join-code'], ['devices', 'list'], ['init']]) {
            const refused = makeIo(clinic);
            expect(await runCli(command, refused.io, deps), command.join(' ')).toBe(1);
            expect(refused.err.join(), command.join(' ')).toMatch(/stores no key for its vault/);
        }
        const demo = makeIo({ ...clinic, NALAMDESK_DEMO: '1' });
        expect(await runCli(['start'], demo.io, deps)).toBe(1);
        expect(demo.err.join()).toMatch(/cannot be used with/);
        initializeDevice.mockRestore();
    });

    it('parses commands, flags and --flag=value', () => {
        const args = parseArgs(['key', 'add', '--provider', 'key-file', '--label=Rack 2', '--force']);
        expect(args.positional).toEqual(['key', 'add']);
        expect(Object.fromEntries(args.flags)).toEqual({ provider: 'key-file', label: 'Rack 2', force: true });
    });

    it('start makes the public demo clinic once, with passwords nobody is told', async () => {
        const { io, out } = makeIo({ ...env, NALAMDESK_DEMO: '1' });
        const provision = vi.spyOn(deps, 'provision');
        expect(await runCli(['start'], io, deps)).toBe(0);
        expect(demoDoctors).toEqual([{ username: 'doctor', password: expect.stringMatching(/^.{32}$/) }]);
        expect(FakeVault.state.pending).toBeNull();
        expect(out.join('\n')).not.toContain('AAAA-BBBB');
        expect(out.join('\n')).not.toContain(demoDoctors[0].password);
        expect(out.join('\n')).not.toContain(provision.mock.calls[0][2]);

        expect(await runCli(['start'], io, deps)).toBe(0);
        expect(provision).toHaveBeenCalledTimes(1);
    });

    it('init creates a key file, provisions, prints the recovery code and audits', async () => {
        fs.writeFileSync(path.join(directory, 'pw'), 'a-strong-admin-password\n');
        const { io, out } = makeIo({ ...env, NALAMDESK_ADMIN_PASSWORD_FILE: path.join(directory, 'pw') });
        const provision = vi.spyOn(deps, 'provision');
        expect(await runCli(['init', '--clinic-name', 'Asha Clinic'], io, deps)).toBe(0);
        expect(fs.statSync(path.join(directory, 'data', 'vault.key')).size).toBe(32);
        expect(provision.mock.calls[0][2]).toBe('a-strong-admin-password');
        expect(provision.mock.calls[0][3]).toEqual({ clinic_name: 'Asha Clinic' });
        expect(out.join('\n')).toContain('Recovery code:  AAAA-BBBB');
        expect(out.join('\n')).toContain('recovery confirm');
        expect(audits).toEqual(['VAULT_INIT: Server vault created with key-file']);
        expect(FakeVault.state.pending).toBe('AAAA-BBBB');
    });

    it('init confirms the recovery code in a terminal', async () => {
        const { io } = makeIo(env, ['a-strong-admin-password', 'a-strong-admin-password', 'aaaa-bbbb'], true);
        expect(await runCli(['init'], io, deps)).toBe(0);
        expect(FakeVault.state.pending).toBeNull();
    });

    it('init refuses weak admin passwords, missing secrets without a terminal, and an existing vault', async () => {
        const weak = makeIo({ ...env, NALAMDESK_ADMIN_PASSWORD: 'short' });
        expect(await runCli(['init'], weak.io, deps)).toBe(1);
        expect(weak.err.join()).toMatch(/at least 12 characters/);

        const headless = makeIo(env);
        expect(await runCli(['init'], headless.io, deps)).toBe(1);
        expect(headless.err.join()).toMatch(/NALAMDESK_ADMIN_PASSWORD_FILE/);

        FakeVault.state.setup = true;
        const again = makeIo({ ...env, NALAMDESK_ADMIN_PASSWORD: 'a-strong-admin-password' });
        const provision = vi.spyOn(deps, 'provision');
        expect(await runCli(['init'], again.io, deps)).toBe(1);
        expect(again.err.join()).toMatch(/already exists/);
        expect(provision).not.toHaveBeenCalled();
    });

    it('import restores a desktop backup with the recovery code, onto the server key provider', async () => {
        const backup = path.join(directory, 'clinic.ndbackup');
        fs.writeFileSync(backup, 'bundle');
        const importBackup = vi.spyOn(deps, 'importBackup');
        const { io, out } = makeIo({ ...env, NALAMDESK_RECOVERY_CODE: ' rcvr-code ' });
        expect(await runCli(['import', backup], io, deps)).toBe(0);
        expect(importBackup.mock.calls[0][2]).toBe(backup);
        expect(importBackup.mock.calls[0][3]).toBe('RCVR-CODE');
        expect(fs.statSync(path.join(directory, 'data', 'vault.key')).size).toBe(32);
        expect(audits).toEqual(['VAULT_IMPORT: Imported desktop backup clinic.ndbackup; unlocks with key-file']);
        expect(out.join('\n')).toMatch(/same one the clinic already has/);

        // The imported vault now starts with the server's key file.
        expect(await runCli(['start'], makeIo(env).io, deps)).toBe(0);
        expect(started?.closed).toBe(true);
    });

    it('import shows and confirms a new recovery code when the backup needed one', async () => {
        const backup = path.join(directory, 'old.ndbackup');
        fs.writeFileSync(backup, 'bundle');
        deps.importBackup = async (vault) => {
            FakeVault.state.setup = true;
            FakeVault.state.slots.push({ id: 'primary', provider: 'key-file', store: (vault as FakeVault).store });
            FakeVault.state.pending = 'NEWC-ODEX';
        };
        const { io, out } = makeIo(env, ['RCVR-CODE', 'newc-odex'], true);
        expect(await runCli(['import', backup], io, deps)).toBe(0);
        expect(out.join('\n')).toContain('New recovery code:  NEWC-ODEX');
        expect(FakeVault.state.pending).toBeNull();
    });

    it('import refuses a wrong recovery code, a missing file, no code without a terminal, and an existing vault', async () => {
        const backup = path.join(directory, 'clinic.ndbackup');
        fs.writeFileSync(backup, 'bundle');
        const wrong = makeIo({ ...env, NALAMDESK_RECOVERY_CODE: 'NOPE-NOPE' });
        expect(await runCli(['import', backup], wrong.io, deps)).toBe(1);
        expect(wrong.err.join()).toMatch(/does not open this backup/);

        const missing = makeIo({ ...env, NALAMDESK_RECOVERY_CODE: 'RCVR-CODE' });
        expect(await runCli(['import', path.join(directory, 'nope.ndbackup')], missing.io, deps)).toBe(1);
        expect(missing.err.join()).toMatch(/does not exist/);

        const usage = makeIo(env);
        expect(await runCli(['import'], usage.io, deps)).toBe(2);

        const headless = makeIo(env);
        expect(await runCli(['import', backup], headless.io, deps)).toBe(1);
        expect(headless.err.join()).toMatch(/NALAMDESK_RECOVERY_CODE_FILE/);

        FakeVault.state.setup = true;
        const importBackup = vi.spyOn(deps, 'importBackup');
        const again = makeIo({ ...env, NALAMDESK_RECOVERY_CODE: 'RCVR-CODE' });
        expect(await runCli(['import', backup], again.io, deps)).toBe(1);
        expect(again.err.join()).toMatch(/already exists/);
        expect(importBackup).not.toHaveBeenCalled();
    });

    it('start unlocks, serves until shutdown, warns about an unconfirmed recovery code, then closes', async () => {
        await runCli(['init'], makeIo({ ...env, NALAMDESK_ADMIN_PASSWORD: 'a-strong-admin-password' }).io, deps);
        const { io, out, err } = makeIo(env);
        expect(await runCli([], io, deps)).toBe(0);
        expect(started).toEqual({ port: 3999, closed: true });
        expect(out.join('\n')).toContain('listening on 0.0.0.0:3999');
        expect(err.join('\n')).toMatch(/recovery code has not been confirmed/);
    });

    it('start explains a key that does not open the vault, and a missing vault', async () => {
        const missing = makeIo(env);
        fs.mkdirSync(path.join(directory, 'data'), { recursive: true });
        fs.writeFileSync(path.join(directory, 'data', 'vault.key'), Buffer.alloc(32), { mode: 0o600 });
        expect(await runCli(['start'], missing.io, deps)).toBe(1);
        expect(missing.err.join()).toMatch(/Run `nalamdesk-server init` first/);

        fs.rmSync(path.join(directory, 'data', 'vault.key'));
        await runCli(['init'], makeIo({ ...env, NALAMDESK_ADMIN_PASSWORD: 'a-strong-admin-password' }).io, deps);
        const wrong = makeIo({ ...env, NALAMDESK_KEY_PROVIDER: 'passphrase', NALAMDESK_PASSPHRASE: 'not the right one' });
        expect(await runCli(['start'], wrong.io, deps)).toBe(1);
        expect(wrong.err.join()).toMatch(/does not open the vault/);
        expect(started).toBeNull();
    });

    it('key add, list and remove manage slots and audit each change', async () => {
        await runCli(['init'], makeIo({ ...env, NALAMDESK_ADMIN_PASSWORD: 'a-strong-admin-password' }).io, deps);

        const add = makeIo({ ...env, NALAMDESK_NEW_PASSPHRASE: 'correct horse battery staple' });
        expect(await runCli(['key', 'add', '--provider', 'passphrase', '--label', 'Night shift'], add.io, deps)).toBe(0);
        const newKey = path.join(directory, 'second.key');
        expect(await runCli(['key', 'add', '--provider', 'key-file', '--key-file', newKey], makeIo(env).io, deps)).toBe(0);
        expect(fs.existsSync(newKey)).toBe(true);

        const viaPassphrase = makeIo({ ...env, NALAMDESK_KEY_PROVIDER: 'passphrase', NALAMDESK_PASSPHRASE: 'correct horse battery staple' });
        expect(await runCli(['key', 'list'], viaPassphrase.io, deps)).toBe(0);
        expect(viaPassphrase.out.join('\n')).toMatch(/passphrase\s+"Night shift"\s+\(unlocked with this\)/);

        const slotId = FakeVault.state.slots[1].id;
        expect(await runCli(['key', 'remove', slotId], makeIo(env).io, deps)).toBe(0);
        expect(FakeVault.state.slots.map((slot) => slot.id)).not.toContain(slotId);
        expect(audits.slice(1)).toEqual([
            `KEY_SLOT_ADD: Added passphrase unlock method ${slotId}, by ${consoleActor(env)}`,
            expect.stringMatching(/^KEY_SLOT_ADD: Added key-file unlock method/),
            `KEY_SLOT_REMOVE: Removed passphrase unlock method ${slotId}, by ${consoleActor(env)}`
        ]);
    });

    it('key add refuses an existing key file path, short passphrases and unknown providers', async () => {
        await runCli(['init'], makeIo({ ...env, NALAMDESK_ADMIN_PASSWORD: 'a-strong-admin-password' }).io, deps);
        const existing = path.join(directory, 'data', 'vault.key');
        const clash = makeIo(env);
        expect(await runCli(['key', 'add', '--provider', 'key-file', '--key-file', existing], clash.io, deps)).toBe(1);
        expect(clash.err.join()).toMatch(/already exists/);
        const short = makeIo({ ...env, NALAMDESK_NEW_PASSPHRASE: 'short' });
        expect(await runCli(['key', 'add', '--provider', 'passphrase'], short.io, deps)).toBe(1);
        const unknown = makeIo(env);
        expect(await runCli(['key', 'add', '--provider', 'hsm'], unknown.io, deps)).toBe(1);
        expect(unknown.err.join()).toMatch(/one of: key-file, passphrase, systemd-creds, tpm, dpapi, kms/);
        expect(FakeVault.state.slots).toHaveLength(1);
    });

    it('init and start with a KMS key command, and add a systemd credential slot', async () => {
        const kek = Buffer.alloc(32, 7).toString('hex');
        deps.keyExec = vi.fn((file: string, args: string[], input?: Buffer) => {
            if (file === 'kms-decrypt') return Buffer.from(`${kek}\n`);
            // systemd-creds: "encrypt" and "decrypt" are both the identity here.
            expect(file).toBe('systemd-creds');
            return Buffer.from(input!);
        });
        const kmsEnv = { ...env, NALAMDESK_KEY_PROVIDER: 'kms', NALAMDESK_KEY_COMMAND: 'kms-decrypt --key "alias/nalamdesk"' };
        expect(await runCli(['init'], makeIo({ ...kmsEnv, NALAMDESK_ADMIN_PASSWORD: 'a-strong-admin-password' }).io, deps)).toBe(0);
        expect(audits).toEqual(['VAULT_INIT: Server vault created with kms']);
        expect(await runCli(['start'], makeIo(kmsEnv).io, deps)).toBe(0);
        expect(started).toEqual({ port: 3999, closed: true });

        const credentialPath = path.join(directory, 'credstore', 'nd-key');
        const add = makeIo(kmsEnv);
        expect(await runCli(['key', 'add', '--provider', 'systemd-creds', '--credential-name', 'nd-key', '--credential-path', credentialPath], add.io, deps)).toBe(0);
        expect(add.out.join('\n')).toContain(`LoadCredentialEncrypted=nd-key:${credentialPath}`);
        expect(fs.statSync(credentialPath).size).toBe(32);

        // After a restart under systemd, the credential alone opens the vault.
        const credDir = path.join(directory, 'run');
        fs.mkdirSync(credDir);
        fs.copyFileSync(credentialPath, path.join(credDir, 'nd-key'));
        const viaCreds = makeIo({ ...env, NALAMDESK_KEY_PROVIDER: 'systemd-creds', NALAMDESK_CREDENTIAL_NAME: 'nd-key', CREDENTIALS_DIRECTORY: credDir });
        expect(await runCli(['key', 'list'], viaCreds.io, deps)).toBe(0);
        expect(viaCreds.out.join('\n')).toMatch(/systemd-creds\s+\(unlocked with this\)/);

        // key add never reuses the loaded credential: a TPM slot under the same name gets its own key.
        const tpmPath = path.join(directory, 'credstore', 'nd-key-tpm');
        const tpmAdd = makeIo({ ...env, NALAMDESK_KEY_PROVIDER: 'systemd-creds', NALAMDESK_CREDENTIAL_NAME: 'nd-key', CREDENTIALS_DIRECTORY: credDir });
        expect(await runCli(['key', 'add', '--provider', 'tpm', '--credential-name', 'nd-key', '--credential-path', tpmPath], tpmAdd.io, deps)).toBe(0);
        expect(tpmAdd.out.join('\n')).toContain('(sealed to this TPM)');
        expect(fs.readFileSync(tpmPath).equals(fs.readFileSync(credentialPath))).toBe(false);
    });

    it('init with systemd credentials writes the credential and names the unit line', async () => {
        deps.keyExec = (_file, _args, input) => Buffer.from(input!);
        const credentialPath = path.join(directory, 'credstore', 'nalamdesk-vault-key');
        const { io, out } = makeIo({ ...env, NALAMDESK_KEY_PROVIDER: 'tpm', NALAMDESK_CREDENTIAL_PATH: credentialPath, NALAMDESK_ADMIN_PASSWORD: 'a-strong-admin-password' });
        expect(await runCli(['init'], io, deps)).toBe(0);
        expect(out.join('\n')).toContain('(sealed to this TPM)');
        expect(out.join('\n')).toContain(`LoadCredentialEncrypted=nalamdesk-vault-key:${credentialPath}`);
        expect(FakeVault.state.slots[0].provider).toBe('tpm');
    });

    it('key add takes DPAPI on Windows only, and refuses a KMS slot without a command', async () => {
        await runCli(['init'], makeIo({ ...env, NALAMDESK_ADMIN_PASSWORD: 'a-strong-admin-password' }).io, deps);
        const dpapi = makeIo(env);
        const blob = path.join(directory, 'k.dpapi');
        const windows = process.platform === 'win32';
        // On Windows this wraps a key with the real DPAPI.
        expect(await runCli(['key', 'add', '--provider', 'dpapi', '--dpapi-blob', blob], dpapi.io, deps)).toBe(windows ? 0 : 1);
        expect(dpapi.err.join()).toMatch(windows ? /^$/ : /only available on Windows/);
        expect(fs.existsSync(blob)).toBe(windows);
        const slots = windows ? 2 : 1;
        const kms = makeIo(env);
        expect(await runCli(['key', 'add', '--provider', 'kms'], kms.io, deps)).toBe(1);
        expect(kms.err.join()).toMatch(/--key-command/);
        expect(FakeVault.state.slots).toHaveLength(slots);
    });

    it('join-code issues a one-time code for a named computer and audits it', async () => {
        await runCli(['init'], makeIo({ ...env, NALAMDESK_ADMIN_PASSWORD: 'a-strong-admin-password' }).io, deps);
        const { io, out } = makeIo(env);
        expect(await runCli(['join-code', '--name', 'Reception PC', '--minutes', '30'], io, deps)).toBe(0);
        expect(joinCodes).toEqual([{ deviceName: 'Reception PC', ttlMs: 30 * 60_000 }]);
        expect(out.join('\n')).toContain('  ND1-ABCD-EFGH');
        expect(out.join('\n')).toContain('until 2026-11-01T12:00:00.000Z');
        expect(out.at(-1)).toBe('It pins the self-signed certificate (SHA-256 abc).');
        expect(audits.at(-1)).toBe(`JOIN_CODE_ISSUE: Issued a join code for "Reception PC" from the server console by ${consoleActor(env)}`);

        const bad = makeIo(env);
        expect(await runCli(['join-code', '--minutes', '0'], bad.io, deps)).toBe(1);
        expect(bad.err.join()).toMatch(/--minutes must be a whole number from 1 to 1440/);
        expect(joinCodes).toHaveLength(1);
    });

    it('devices list and revoke manage joined computers', async () => {
        await runCli(['init'], makeIo({ ...env, NALAMDESK_ADMIN_PASSWORD: 'a-strong-admin-password' }).io, deps);
        const empty = makeIo(env);
        expect(await runCli(['devices', 'list'], empty.io, deps)).toBe(0);
        expect(empty.out.join()).toMatch(/No computers have joined yet/);

        devices = [{ id: 'dev_1', name: 'Reception PC', joinedAt: Date.UTC(2026, 10, 1, 9, 0), lastSeenAt: Date.UTC(2026, 10, 1, 10, 30), lastIp: '192.168.1.20', revokedAt: null }];
        const list = makeIo(env);
        expect(await runCli(['devices', 'list'], list.io, deps)).toBe(0);
        expect(list.out).toEqual(['dev_1  "Reception PC"  joined 2026-11-01 09:00  last seen 2026-11-01 10:30  192.168.1.20']);

        const revoke = makeIo(env);
        expect(await runCli(['devices', 'revoke', 'dev_1'], revoke.io, deps)).toBe(0);
        expect(revoke.out.join()).toContain('Revoked "Reception PC" dev_1');
        expect(audits.at(-1)).toBe(`DEVICE_REVOKE: Revoked computer dev_1 from the server console by ${consoleActor(env)}`);

        const again = makeIo(env);
        expect(await runCli(['devices', 'revoke', 'dev_1'], again.io, deps)).toBe(1);
        expect(again.err.join()).toMatch(/already revoked/);
        const unknown = makeIo(env);
        expect(await runCli(['devices', 'revoke', 'dev_9'], unknown.io, deps)).toBe(1);
        expect(unknown.err.join()).toMatch(/No joined computer/);
        expect(await runCli(['devices'], makeIo(env).io, deps)).toBe(2);
    });

    it('status reconciles an interrupted init before reporting', async () => {
        const reconcile = vi.spyOn(FakeVault.prototype, 'reconcileProvisioning');
        const isSetup = vi.spyOn(FakeVault.prototype, 'isSetup');
        const { io, out } = makeIo(env);
        await runCli(['status'], io, deps);
        expect(reconcile).toHaveBeenCalledWith(path.join(directory, 'data', 'nalamdesk.db'), path.join(directory, 'data'));
        expect(reconcile.mock.invocationCallOrder[0]).toBeLessThan(isSetup.mock.invocationCallOrder[0]);
        expect(out.join('\n')).toContain('Data directory:');
        reconcile.mockRestore();
        isSetup.mockRestore();
    });

    it('prints usage for help and unknown commands', async () => {
        const help = makeIo(env);
        expect(await runCli(['help'], help.io, deps)).toBe(0);
        expect(help.out.join()).toContain('Usage: nalamdesk-server');
        const unknown = makeIo(env);
        expect(await runCli(['frobnicate'], unknown.io, deps)).toBe(2);
    });
    async function initVault() {
        const { io } = makeIo({ ...env, NALAMDESK_ADMIN_PASSWORD: 'a-strong-admin-password' });
        expect(await runCli(['init'], io, deps)).toBe(0);
        audits = [];
    }

    it('backup writes a bundle under the data directory by default and audits it', async () => {
        await initVault();
        const { io, out } = makeIo(env);
        expect(await runCli(['backup'], io, deps)).toBe(0);
        expect(backupCalls.created).toHaveLength(1);
        expect(backupCalls.created[0]).toMatch(/data[\\/]backups[\\/]nalamdesk-manual-backup-.*\.ndbackup$/);
        expect(out.join('\n')).toContain('recovery code');
        expect(audits[0]).toMatch(/^BACKUP_LOCAL: /);
    });

    it('backup honours --out and refuses to overwrite a file', async () => {
        await initVault();
        const target = path.join(directory, 'nightly.ndbackup');
        expect(await runCli(['backup', '--out', target], makeIo(env).io, deps)).toBe(0);
        expect(backupCalls.created).toEqual([target]);
        fs.writeFileSync(target, 'x');
        const clash = makeIo(env);
        expect(await runCli(['backup', '--out', target], clash.io, deps)).toBe(1);
        expect(clash.err.join()).toMatch(/already exists/);
    });

    it('restore replaces an existing vault with the recovery code from the environment', async () => {
        await initVault();
        const bundle = path.join(directory, 'clinic.ndbackup');
        fs.writeFileSync(bundle, 'bundle');
        const { io, out } = makeIo({ ...env, NALAMDESK_RECOVERY_CODE: ' cccc-dddd\n' });
        expect(await runCli(['restore', bundle], io, deps)).toBe(0);
        expect(backupCalls.restored).toEqual([[bundle, 'CCCC-DDDD']]);
        expect(fs.existsSync(path.join(directory, 'data', 'server.pid'))).toBe(false);
        const printed = out.join('\n');
        expect(printed).toContain('/snap.ndbackup');
        expect(printed).toContain('key add');
        expect(audits[0]).toMatch(/^BACKUP_RESTORE: /);
    });

    it('restore points an empty data directory to import', async () => {
        const bundle = path.join(directory, 'clinic.ndbackup');
        fs.writeFileSync(bundle, 'bundle');
        const { io, err } = makeIo({ ...env, NALAMDESK_RECOVERY_CODE: 'eeee-ffff' });
        expect(await runCli(['restore', bundle], io, deps)).toBe(1);
        expect(err.join()).toMatch(/nalamdesk-server import/);
        expect(backupCalls.restored).toEqual([]);
        expect(fs.existsSync(path.join(directory, 'data', 'server.pid'))).toBe(false);
    });

    it('restore checks its input, the recovery code and a running server', async () => {
        expect(await runCli(['restore'], makeIo(env).io, deps)).toBe(2);
        const missing = makeIo(env);
        expect(await runCli(['restore', path.join(directory, 'nope')], missing.io, deps)).toBe(1);
        expect(missing.err.join()).toMatch(/does not exist/);

        const bundle = path.join(directory, 'clinic.ndbackup');
        fs.writeFileSync(bundle, 'bundle');
        const headless = makeIo(env);
        expect(await runCli(['restore', bundle], headless.io, deps)).toBe(1);
        expect(headless.err.join()).toMatch(/NALAMDESK_RECOVERY_CODE_FILE/);

        await initVault();
        backupCalls.restoreError = new Error('INVALID_RECOVERY_CODE');
        const wrong = makeIo({ ...env, NALAMDESK_RECOVERY_CODE: 'x' });
        expect(await runCli(['restore', bundle], wrong.io, deps)).toBe(1);
        expect(wrong.err.join()).toMatch(/does not open this backup/);

        fs.mkdirSync(path.join(directory, 'data'), { recursive: true });
        fs.writeFileSync(path.join(directory, 'data', 'server.pid'), String(process.ppid));
        const running = makeIo({ ...env, NALAMDESK_RECOVERY_CODE: 'x' });
        expect(await runCli(['restore', bundle], running.io, deps)).toBe(1);
        expect(running.err.join()).toMatch(/Stop the server/);
    });

    it('remote-access takes --move before or after the address', async () => {
        fs.mkdirSync(path.join(directory, 'data'), { recursive: true });
        const address = `relay.example.org#${'k'.repeat(43)}`;
        for (const argv of [['remote-access', 'on', '--move', address], ['remote-access', 'on', address, '--move']]) {
            expect(await runCli(argv, makeIo(env).io, deps)).toBe(0);
            expect(readSettings(path.join(directory, 'data'))).toMatchObject({ on: true, address, move: true });
        }
    });

    describe('new-keys', () => {
        it('replaces the keys once the admin types the words, and records who did', async () => {
            await initialise();
            const refused = makeIo(env, ['new keys'], true);
            expect(await runCli(['new-keys'], refused.io, deps)).toBe(1);
            expect(keysReplaced).toBe(0);

            const typed = makeIo(env, ['NEW KEYS'], true);
            expect(await runCli(['new-keys'], typed.io, deps)).toBe(0);
            expect(keysReplaced).toBe(1);
            expect(typed.out.join('\n')).toMatch(/must join again/);
            expect(audits).toEqual([expect.stringMatching(/^SERVER_KEYS_REPLACED: Keys replaced from the CLI, by .+/)]);
        });

        it('needs --yes where nobody can answer, and a stopped server', async () => {
            expect(await runCli(['new-keys', '--yes'], makeIo(env).io, deps)).toBe(1);
            await initialise();
            const unattended = makeIo(env);
            expect(await runCli(['new-keys'], unattended.io, deps)).toBe(1);
            expect(unattended.err.join('\n')).toMatch(/--yes/);

            const held = openLock(path.join(directory, 'data', 'server.lock'));
            held.exec('BEGIN EXCLUSIVE');
            fs.writeFileSync(path.join(directory, 'data', 'server.pid'), `${process.pid}\nos-lock\n`);
            const running = makeIo(env);
            expect(await runCli(['new-keys', '--yes'], running.io, deps)).toBe(1);
            expect(running.err.join('\n')).toMatch(/Stop the server/);
            held.close();
            expect(keysReplaced).toBe(0);

            expect(await runCli(['new-keys', '--yes'], makeIo(env).io, deps)).toBe(0);
            expect(keysReplaced).toBe(1);
        });
    });

    describe('run lock after a crash', () => {
        const lockFile = () => path.join(directory, 'data', 'server.pid');
        // What a killed server leaves behind: its pid file, and no lock held.
        const leftBehind = (pid: number) => fs.writeFileSync(lockFile(), `${pid}\nos-lock\n`);
        const otherServer = () => {
            const db = openLock(path.join(directory, 'data', 'server.lock'));
            db.exec('BEGIN EXCLUSIVE');
            return db;
        };

        it('starts again when the dead server had the same pid, as every container does', async () => {
            await initVault();
            leftBehind(process.pid);
            expect(await runCli(['start'], makeIo(env).io, deps)).toBe(0);
            expect(fs.existsSync(lockFile())).toBe(false);
        });

        it('starts again when the pid now belongs to another program, as after a reboot', async () => {
            await initVault();
            leftBehind(process.ppid);
            expect(await runCli(['start'], makeIo(env).io, deps)).toBe(0);
        });

        it('restores after a crash too', async () => {
            await initVault();
            leftBehind(process.ppid);
            const bundle = path.join(directory, 'clinic.ndbackup');
            fs.writeFileSync(bundle, 'bundle');
            expect(await runCli(['restore', bundle], makeIo({ ...env, NALAMDESK_RECOVERY_CODE: 'x' }).io, deps)).toBe(0);
        });

        it('still refuses while another container really holds the data folder', async () => {
            await initVault();
            const held = otherServer();
            const bundle = path.join(directory, 'clinic.ndbackup');
            fs.writeFileSync(bundle, 'bundle');
            // Both containers call themselves the same pid.
            fs.writeFileSync(lockFile(), `${process.pid}\nos-lock\n`);
            try {
                const start = makeIo(env);
                expect(await runCli(['start'], start.io, deps)).toBe(1);
                expect(start.err.join()).toMatch(/already running/);
                const restore = makeIo({ ...env, NALAMDESK_RECOVERY_CODE: 'x' });
                expect(await runCli(['restore', bundle], restore.io, deps)).toBe(1);
                expect(restore.err.join()).toMatch(/Stop the server/);
                expect(backupCalls.restored).toEqual([]);
                expect(fs.readFileSync(lockFile(), 'utf8')).toBe(`${process.pid}\nos-lock\n`);
            } finally {
                held.close();
            }
        });

        it('lets go of the data folder when it stops', async () => {
            await initVault();
            expect(await runCli(['start'], makeIo(env).io, deps)).toBe(0);
            otherServer().close();
        });

        it('does not guess about a lock an older version wrote, and says how to clear it', async () => {
            await initVault();
            fs.writeFileSync(lockFile(), String(process.pid));
            const start = makeIo(env);
            expect(await runCli(['start'], start.io, deps)).toBe(1);
            expect(start.err.join()).toContain(`delete ${lockFile()}`);
            // Refusing must not leave the folder held.
            otherServer().close();
        });
    });

    it('start holds a run lock while serving and refuses a second server', async () => {
        await initVault();
        const lock = path.join(directory, 'data', 'server.pid');
        deps.waitForShutdown = async () => {
            expect(fs.readFileSync(lock, 'utf8')).toBe(`${process.pid}\nos-lock\n`);
        };
        expect(await runCli(['start'], makeIo(env).io, deps)).toBe(0);
        expect(fs.existsSync(lock)).toBe(false);

        fs.writeFileSync(lock, String(process.ppid));
        const second = makeIo(env);
        expect(await runCli(['start'], second.io, deps)).toBe(1);
        expect(second.err.join()).toMatch(/already running/);

        fs.writeFileSync(lock, '999999999');
        expect(await runCli(['start'], makeIo(env).io, deps)).toBe(0);
        expect(fs.readdirSync(path.join(directory, 'data')).filter((name) => name.startsWith('server.pid'))).toEqual([]);

        // A lock still being written (no pid yet) is never taken over.
        fs.writeFileSync(lock, '');
        const empty = makeIo(env);
        expect(await runCli(['start'], empty.io, deps)).toBe(1);
        expect(empty.err.join()).toMatch(/already running/);
    });
});

describe('consoleActor', () => {
    it('names the OS account, the account behind sudo, and the machine', () => {
        const system = { user: () => 'root', host: () => 'clinic-server' };
        expect(consoleActor({}, system)).toBe('root on clinic-server');
        expect(consoleActor({ SUDO_USER: 'asha' }, system)).toBe('asha (sudo as root) on clinic-server');
        expect(consoleActor({ SUDO_USER: 'root' }, system)).toBe('root on clinic-server');
    });
});

describe('handDataDirToServiceOwner', () => {
    let dir: string;
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nd-owner-'));
        fs.mkdirSync(path.join(dir, 'tls'));
        fs.writeFileSync(path.join(dir, 'security.json'), '{}');
        fs.writeFileSync(path.join(dir, 'tls', 'server.crt'), 'x');
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    const recorder = (uid: number) => {
        const calls: Array<[string, number, number]> = [];
        return { calls, os: { getuid: () => uid, chown: (t: string, u: number, g: number) => { calls.push([path.relative(dir, t), u, g]); } } };
    };

    it('chowns the whole data directory to NALAMDESK_SERVICE_OWNER when root', () => {
        const { calls, os: fakeOs } = recorder(0);
        const err: string[] = [];
        handDataDirToServiceOwner(dir, { env: { NALAMDESK_SERVICE_OWNER: '998:997' }, err: (l) => err.push(l) }, fakeOs);
        expect(calls).toHaveLength(4);
        expect(calls).toEqual(expect.arrayContaining([['', 998, 997], ['security.json', 998, 997], ['tls', 998, 997], [path.join('tls', 'server.crt'), 998, 997]]));
        expect(err).toEqual([]);
    });

    it('does nothing without the variable, with a malformed one, or when not root', () => {
        const io = (owner?: string) => ({ env: owner ? { NALAMDESK_SERVICE_OWNER: owner } : {}, err: () => undefined });
        const root = recorder(0);
        handDataDirToServiceOwner(dir, io(), root.os);
        handDataDirToServiceOwner(dir, io('nalamdesk'), root.os);
        const user = recorder(1000);
        handDataDirToServiceOwner(dir, io('998:997'), user.os);
        expect([...root.calls, ...user.calls]).toEqual([]);
    });

    it('tells the operator how to fix ownership when chown fails', () => {
        const err: string[] = [];
        handDataDirToServiceOwner(dir, { env: { NALAMDESK_SERVICE_OWNER: '998:997' }, err: (l) => err.push(l) },
            { getuid: () => 0, chown: () => { throw new Error('EPERM'); } });
        expect(err.join()).toMatch(/chown -R nalamdesk:nalamdesk/);
    });
});
