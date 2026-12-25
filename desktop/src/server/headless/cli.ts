import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { DeviceKeyStore } from '../../main/services/DeviceKeyStore';
import {
    KEY_FILE_PROVIDER,
    KeyFileStore,
    PASSPHRASE_MIN_LENGTH,
    PASSPHRASE_PROVIDER,
    PassphraseKeyStore
} from '../../main/services/HeadlessKeyStores';
import {
    DEFAULT_CREDENTIAL_NAME,
    DEFAULT_CREDSTORE_DIR,
    DPAPI_PROVIDER,
    DpapiStore,
    KMS_PROVIDER,
    KeyCommandStore,
    SYSTEMD_CREDS_PROVIDER,
    SystemdCredsStore,
    TPM_PROVIDER,
    type KeyExec
} from '../../main/services/ExternalKeyStores';
import type { KeySlotSummary } from '../../main/services/SecurityService';
import type { CloudBackupStatus, CloudCopy } from '../../main/cloud/CloudBackupService';
import { createOffsiteTarget } from './offsite';
import { readSettings, readState, turnOff, turnOn } from '../remote/settings';
import { PUBLIC_DEMO_USERNAME } from '../public-demo';
import { CLINIC_KEY_PROVIDER, KEY_PROVIDERS, loadServerConfig, readSecretFromEnv, type KeyProviderConfig, type ServerConfig } from './config';

/**
 * `nalamdesk-server` commands (ADR 0001, #192). Everything the CLI touches is
 * injected so the command logic is tested without a native SQLCipher build.
 */

export const ADMIN_PASSWORD_MIN_LENGTH = 12;

export interface CliIO {
    out(line: string): void;
    err(line: string): void;
    /** True when a person can answer prompts. */
    interactive: boolean;
    prompt(question: string, options?: { secret?: boolean }): Promise<string>;
    env: NodeJS.ProcessEnv;
}

/** The slice of SecurityService the CLI uses. */
export interface CliVault {
    isSetup(dataDir: string): { isSetup: boolean; vaultState: string };
    reconcileProvisioning(dbPath: string, dataDir: string): void;
    initializeDevice(dbPath: string, dataDir: string): Promise<unknown>;
    getDb(): any;
    closeDb(): void;
    listKeySlots(): KeySlotSummary[];
    addKeySlot(store: DeviceKeyStore, label?: string): KeySlotSummary;
    removeKeySlot(id: string): void;
    getPendingRecoveryCode(): string | null;
    acknowledgePendingRecoveryCode(code: string): void;
    regenerateRecoveryCode(): Promise<string>;
}

/** The slice of DatabaseService the CLI uses. */
export interface CliDatabase {
    setDb(db: any): void;
    migrate(options?: { skipBackup?: boolean }): Promise<void>;
    logAudit(action: string, table: string, recordId: number | null, userId: number | null, details: string): void;
    seedPublicDemo(doctor: { username: string; password: string }): Promise<void>;
}

export interface RunningServer {
    close(): Promise<void>;
}

/** Backup and restore of the server's vault (BackupService). */
export interface CliBackups {
    createBackupBundle(destination: string): Promise<string>;
    restoreLocalBackup(bundlePath: string, recoveryCode: string): Promise<{ preRestoreSnapshot?: string }>;
}

/** Private backup to NalamDesk Cloud (CloudBackupService). */
export interface CliCloudBackup {
    status(): CloudBackupStatus;
    enable(input: { recoveryCode: unknown; clinicName: unknown; phone: unknown }): Promise<CloudBackupStatus>;
    refresh(): Promise<CloudBackupStatus>;
    disable(): CloudBackupStatus;
    addRecoveryCode(code: string): Promise<void>;
    listCopies(recoveryCode: unknown): Promise<CloudCopy[]>;
    download(recoveryCode: unknown, versionId: string, destination: string): Promise<void>;
}

/** A computer joined to this server, as `devices list` shows it. */
export interface CliJoinedDevice {
    id: string;
    name: string;
    joinedAt: number;
    lastSeenAt: number | null;
    lastIp: string | null;
    revokedAt: number | null;
}

/** Join codes and joined computers, against the open vault. */
export interface CliDeviceAdmin {
    /** `pin` says which certificate the code pins, as the running server serves it. */
    issueJoinCode(input: { deviceName?: string | null; ttlMs: number }): { code: string; expiresAt: number; deviceName: string | null; pin: string };
    /** Throws while remote access is off. */
    issueJoinLink(input: { deviceName?: string | null; ttlMs: number }): { link: string; expiresAt: number; deviceName: string | null };
    listDevices(): CliJoinedDevice[];
    revokeDevice(id: string): boolean;
}

/**
 * Who ran a console command, for the audit log: the OS account (and the
 * account behind sudo) and the machine. Console commands need the server's
 * key, so this names the person holding it.
 */
export function consoleActor(env: NodeJS.ProcessEnv, system: { user(): string; host(): string } = {
    user: () => { try { return os.userInfo().username; } catch { return env['USER'] || env['USERNAME'] || 'unknown'; } },
    host: () => os.hostname()
}): string {
    const user = system.user();
    const sudo = env['SUDO_USER'] && env['SUDO_USER'] !== user ? `${env['SUDO_USER']} (sudo as ${user})` : user;
    return `${sudo} on ${system.host()}`;
}

export const JOIN_CODE_DEFAULT_MINUTES = 15;
export const JOIN_CODE_MAX_MINUTES = 24 * 60;

export interface CliDeps {
    /** Opens a SQLite file that only serves as a lock on the data folder. */
    openLockDatabase(file: string): LockDatabase;
    createVault(store: DeviceKeyStore): CliVault;
    createDatabase(): CliDatabase;
    provision(vault: CliVault, database: CliDatabase, adminPassword: string, clinic: Record<string, unknown>,
        config: ServerConfig): Promise<string>;
    /** Restores a desktop backup bundle into an empty data directory and unlocks it. */
    importBackup(vault: CliVault, database: CliDatabase, backupPath: string, recoveryCode: string,
        store: DeviceKeyStore, config: ServerConfig): Promise<void>;
    startServer(vault: CliVault, database: CliDatabase, store: DeviceKeyStore, config: ServerConfig, io: CliIO): Promise<RunningServer>;
    createBackups(vault: CliVault, database: CliDatabase, store: DeviceKeyStore, config: ServerConfig): CliBackups;
    /** Without a vault, only listing and downloading work. */
    createCloudBackup(vault?: CliVault, database?: CliDatabase, store?: DeviceKeyStore): CliCloudBackup;
    /** Resolves when the process is asked to stop. */
    waitForShutdown(): Promise<void>;
    createDeviceAdmin(database: CliDatabase, config: ServerConfig, env: NodeJS.ProcessEnv): CliDeviceAdmin;
    /** A new certificate at the next start, new remote-access keys, and every access token ends. */
    replaceKeys(database: CliDatabase, config: ServerConfig): void;
    /** Runs systemd-creds, PowerShell (DPAPI) and key commands. Tests replace it. */
    keyExec?: KeyExec;
}

interface ParsedArgs {
    positional: string[];
    flags: Map<string, string | true>;
}

export function parseArgs(argv: string[]): ParsedArgs {
    const positional: string[] = [];
    const flags = new Map<string, string | true>();
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg.startsWith('--')) {
            const eq = arg.indexOf('=');
            if (eq !== -1) {
                flags.set(arg.slice(2, eq), arg.slice(eq + 1));
            } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
                flags.set(arg.slice(2), argv[++i]);
            } else {
                flags.set(arg.slice(2), true);
            }
        } else {
            positional.push(arg);
        }
    }
    return { positional, flags };
}

function flagString(args: ParsedArgs, name: string): string | undefined {
    const value = args.flags.get(name);
    if (value === true) throw new Error(`--${name} needs a value.`);
    return value;
}

export const USAGE = `Usage: nalamdesk-server <command> [options]

Commands:
  init [--clinic-name <name>]    Create the encrypted vault and the admin account.
  start                          Unlock the vault and serve clients (default).
  status                         Show whether the vault is set up.
  import <backup.ndbackup>       Move a single-PC clinic onto this server from its backup.
  key list                       List the ways this vault can be unlocked.
  key add --provider key-file --key-file <path> [--label <text>]
  key add --provider passphrase [--label <text>]
  key add --provider systemd-creds|tpm [--credential-name <name>] [--credential-path <path>]
  key add --provider dpapi --dpapi-blob <path>
  key add --provider kms --key-command <command>
  key remove <slot-id>           Remove an unlock method.
  recovery confirm               Confirm you saved the recovery code.
  recovery new                   Make a new recovery code. The old one stops working for new backups.
  cloud-backup status            Show private backup to NalamDesk Cloud.
  cloud-backup enable --clinic-name <name> --phone <number>
                                 Upload each daily backup, still encrypted, to NalamDesk Cloud.
  cloud-backup disable           Stop uploading. Stored copies are not touched.
  cloud-backup download [--out <file>] [--copy <number>]
                                 Fetch a stored copy with the recovery code, then \`import\` or \`restore\` it.
  backup [--out <file>]          Write an encrypted backup (default: <data dir>/backups).
  restore <file>                 Replace the vault with a backup. Stop the server first.
  new-keys [--yes]               Replace the server's certificate and remote-access keys, for a stolen
                                 backup. Computers must join again. Stop the server first.
  join-code [--name <computer>] [--minutes <n>]
                                 Issue a one-time code that joins a computer (default 15 minutes).
  join-link [--name <computer>] [--minutes <n>]
                                 The same for a computer away from the clinic. Needs remote access on.
  devices list                   List joined computers.
  devices revoke <id>            Revoke a computer and sign out its sessions.
  remote-access on <address>     Let joined computers reach this server from anywhere, through a relay.
      [--move]                   This computer replaces the one that was using the clinic's name.
  remote-access off | status     Turn it off, or show whether the relay is connected. Off until turned on.
  note-upgrade --from <version> --to <version> --outcome changed|returned
                                 Record a version change of this server in the audit log.

Options:
  --config <file>                JSON config file (or NALAMDESK_CONFIG).

Environment:
  NALAMDESK_DATA_DIR, NALAMDESK_HOST, NALAMDESK_PORT, NALAMDESK_STATIC_PATH,
  NALAMDESK_KEY_PROVIDER (key-file | passphrase | systemd-creds | tpm | dpapi | kms, or
    clinic: the server stores no key and starts locked until the recovery code unlocks it),
  NALAMDESK_KEY_FILE, NALAMDESK_PASSPHRASE_FILE or NALAMDESK_PASSPHRASE,
  NALAMDESK_CREDENTIAL_NAME, NALAMDESK_CREDENTIAL_PATH, NALAMDESK_DPAPI_BLOB,
  NALAMDESK_KEY_COMMAND,
  NALAMDESK_TLS_CERT and NALAMDESK_TLS_KEY (default: a self-signed certificate),
  NALAMDESK_TLS=proxy (TLS ends at a reverse proxy), NALAMDESK_PUBLIC_HOSTNAMES,
  NALAMDESK_ADMIN_PASSWORD_FILE or NALAMDESK_ADMIN_PASSWORD (init only),
  NALAMDESK_RECOVERY_CODE_FILE or NALAMDESK_RECOVERY_CODE (import, restore and cloud-backup),
  NALAMDESK_BACKUP_API_URL (where cloud backup is, if this build does not say).
  NALAMDESK_BILLING_API_URL (where plans are paid for, likewise).`;

async function askTwice(io: CliIO, label: string): Promise<string> {
    const first = await io.prompt(`${label}: `, { secret: true });
    const second = await io.prompt(`Repeat ${label.toLowerCase()}: `, { secret: true });
    if (first !== second) throw new Error(`The two ${label.toLowerCase()} entries do not match.`);
    return first;
}

async function readPassphrase(io: CliIO, confirm: boolean, envName = 'NALAMDESK_PASSPHRASE'): Promise<string> {
    const fromEnv = readSecretFromEnv(envName, io.env);
    if (fromEnv !== undefined) return fromEnv;
    if (!io.interactive) {
        throw new Error(`The vault uses a passphrase. Set ${envName}_FILE, or run this command in a terminal.`);
    }
    return confirm ? askTwice(io, 'Vault passphrase') : io.prompt('Vault passphrase: ', { secret: true });
}

function credentialUnitLine(name: string, credentialPath: string): string {
    return path.dirname(credentialPath) === DEFAULT_CREDSTORE_DIR && path.basename(credentialPath) === name
        ? `LoadCredentialEncrypted=${name}`
        : `LoadCredentialEncrypted=${name}:${credentialPath}`;
}

const CLINIC_HOLDS_KEY = 'This server stores no key for its vault (NALAMDESK_KEY_PROVIDER=clinic), so this command cannot open it. ' +
    '`start` serves it locked until the recovery code unlocks it.';

/** Stands in for the key store a clinic-held vault does not have. */
export const NO_STORED_KEY: DeviceKeyStore = {
    status: () => ({ available: false, provider: CLINIC_KEY_PROVIDER, message: CLINIC_HOLDS_KEY }),
    protect: () => { throw new Error(CLINIC_HOLDS_KEY); },
    unprotect: () => { throw new Error(CLINIC_HOLDS_KEY); }
};

function assertKeyIsStored(config: ServerConfig): void {
    if (config.keyProvider.provider === CLINIC_KEY_PROVIDER) throw new Error(CLINIC_HOLDS_KEY);
}

function assertAvailable(store: DeviceKeyStore): DeviceKeyStore {
    const status = store.status();
    if (!status.available) throw new Error(status.message || `The ${status.provider} key is not usable.`);
    return store;
}

/**
 * Builds a key store for a provider. `create` makes new key material (a key
 * file, an encrypted systemd credential, a DPAPI blob) when none exists yet.
 */
async function buildKeyStore(provider: KeyProviderConfig, io: CliIO, exec: KeyExec | undefined,
    options: { create: boolean; passphraseEnv: string; reuseLoaded?: boolean }): Promise<DeviceKeyStore> {
    switch (provider.provider) {
        case KEY_FILE_PROVIDER: {
            if (options.create && !fs.existsSync(provider.keyPath)) {
                const store = KeyFileStore.create(provider.keyPath);
                io.out(`Created key file ${provider.keyPath}. Back it up separately from the database, and keep disk encryption on.`);
                return store;
            }
            return assertAvailable(new KeyFileStore(provider.keyPath));
        }
        case PASSPHRASE_PROVIDER: {
            const passphrase = await readPassphrase(io, options.create, options.passphraseEnv);
            if (options.create && [...passphrase.normalize('NFKC')].length < PASSPHRASE_MIN_LENGTH) {
                throw new Error(`Use at least ${PASSPHRASE_MIN_LENGTH} characters.`);
            }
            return new PassphraseKeyStore(passphrase);
        }
        case SYSTEMD_CREDS_PROVIDER:
        case TPM_PROVIDER: {
            const tpm = provider.provider === TPM_PROVIDER;
            const loaded = new SystemdCredsStore({ name: provider.credentialName, tpm, env: io.env });
            if (!options.create) return assertAvailable(loaded);
            // init may adopt a credential the admin already loaded; key add always makes a new one.
            if (options.reuseLoaded && loaded.status().available) return loaded;
            const store = SystemdCredsStore.create({ name: provider.credentialName, tpm, env: io.env, outputPath: provider.credentialPath, exec });
            io.out(`Created encrypted credential ${provider.credentialPath}${tpm ? ' (sealed to this TPM)' : ''}.`);
            io.out(`Add \`${credentialUnitLine(provider.credentialName, provider.credentialPath)}\` to the nalamdesk-server service unit.`);
            return store;
        }
        case DPAPI_PROVIDER: {
            if (options.create && !fs.existsSync(provider.blobPath)) {
                const store = DpapiStore.create(provider.blobPath, { exec });
                io.out(`Created DPAPI key ${provider.blobPath}. Only this Windows account on this machine can open it.`);
                return store;
            }
            return assertAvailable(new DpapiStore(provider.blobPath, { exec }));
        }
        case KMS_PROVIDER:
            return assertAvailable(new KeyCommandStore(provider.command, { exec }));
        case CLINIC_KEY_PROVIDER:
            throw new Error(CLINIC_HOLDS_KEY);
    }
}

/** Opens the configured key store. `create` makes new key material on first init. */
export async function openKeyStore(config: ServerConfig, io: CliIO, options: { create?: boolean; exec?: KeyExec } = {}): Promise<DeviceKeyStore> {
    return buildKeyStore(config.keyProvider, io, options.exec, {
        create: !!options.create, passphraseEnv: 'NALAMDESK_PASSPHRASE', reuseLoaded: true
    });
}

/** The provider settings for `key add`, from flags. New key material is always created. */
async function newSlotProvider(args: ParsedArgs, io: CliIO): Promise<KeyProviderConfig> {
    const provider = flagString(args, 'provider');
    switch (provider) {
        case KEY_FILE_PROVIDER: {
            const keyPath = flagString(args, 'key-file');
            if (!keyPath) throw new Error('--key-file <path> is required: the new key file to create.');
            if (fs.existsSync(keyPath)) throw new Error(`${keyPath} already exists. Choose a new path.`);
            return { provider, keyPath: path.resolve(keyPath) };
        }
        case PASSPHRASE_PROVIDER:
            return { provider };
        case SYSTEMD_CREDS_PROVIDER:
        case TPM_PROVIDER: {
            const credentialName = flagString(args, 'credential-name') ?? DEFAULT_CREDENTIAL_NAME;
            const credentialPath = path.resolve(flagString(args, 'credential-path') ?? path.join(DEFAULT_CREDSTORE_DIR, credentialName));
            if (fs.existsSync(credentialPath)) throw new Error(`${credentialPath} already exists. Choose a new --credential-name or --credential-path.`);
            return { provider, credentialName, credentialPath };
        }
        case DPAPI_PROVIDER: {
            const blobPath = flagString(args, 'dpapi-blob');
            if (!blobPath) throw new Error('--dpapi-blob <path> is required: the new DPAPI key file to create.');
            if (fs.existsSync(blobPath)) throw new Error(`${blobPath} already exists. Choose a new path.`);
            return { provider, blobPath: path.resolve(blobPath) };
        }
        case KMS_PROVIDER: {
            const command = flagString(args, 'key-command') ?? io.env['NALAMDESK_NEW_KEY_COMMAND'];
            if (!command?.trim()) throw new Error('--key-command <command> is required: a command that prints the key.');
            return { provider, command };
        }
        default:
            throw new Error(`--provider must be one of: ${KEY_PROVIDERS.join(', ')}.`);
    }
}

export async function unlock(config: ServerConfig, io: CliIO, deps: CliDeps): Promise<{ vault: CliVault; database: CliDatabase; store: DeviceKeyStore }> {
    const store = await openKeyStore(config, io, { exec: deps.keyExec });
    const vault = deps.createVault(store);
    vault.reconcileProvisioning(config.dbPath, config.dataDir);
    const state = vault.isSetup(config.dataDir);
    if (!state.isSetup) throw new Error('This server has no vault yet. Run `nalamdesk-server init` first.');
    try {
        await vault.initializeDevice(config.dbPath, config.dataDir);
    } catch (error: any) {
        if (error?.message === 'DEVICE_UNLOCK_FAILED') {
            throw new Error('DEVICE_UNLOCK_FAILED: this key provider does not open the vault. Check its key, or recover with the recovery code.');
        }
        throw error;
    }
    const database = deps.createDatabase();
    database.setDb(vault.getDb());
    await database.migrate();
    return { vault, database, store };
}

function printSlots(io: CliIO, slots: KeySlotSummary[]): void {
    for (const slot of slots) {
        const parts = [slot.id.padEnd(16), slot.provider.padEnd(14)];
        parts.push(slot.label ? `"${slot.label}"` : '');
        if (slot.unlockedWith) parts.push('(unlocked with this)');
        if (!slot.removable) parts.push('(required)');
        io.out(parts.filter(Boolean).join('  '));
    }
}

async function confirmRecovery(vault: CliVault, io: CliIO, onConfirmed?: (code: string) => Promise<void>): Promise<boolean> {
    const pending = vault.getPendingRecoveryCode();
    if (!pending) return true;
    if (!io.interactive) return false;
    const typed = (await io.prompt('Type the recovery code to confirm you saved it: ')).trim().toUpperCase();
    try {
        vault.acknowledgePendingRecoveryCode(typed);
        io.out('Recovery code confirmed.');
    } catch {
        io.err('That code does not match. Run `nalamdesk-server recovery confirm` to try again.');
        return false;
    }
    await onConfirmed?.(typed);
    return true;
}

async function cmdInit(args: ParsedArgs, config: ServerConfig, io: CliIO, deps: CliDeps): Promise<number> {
    assertKeyIsStored(config);
    fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
    try {
        assertNoVault(config, deps);
    } catch (error: any) {
        io.err(error.message);
        return 1;
    }

    let adminPassword = readSecretFromEnv('NALAMDESK_ADMIN_PASSWORD', io.env);
    if (adminPassword === undefined) {
        if (!io.interactive) throw new Error('Set NALAMDESK_ADMIN_PASSWORD_FILE, or run init in a terminal.');
        adminPassword = await askTwice(io, 'Admin password');
    }
    if ([...adminPassword].length < ADMIN_PASSWORD_MIN_LENGTH) {
        throw new Error(`The admin password needs at least ${ADMIN_PASSWORD_MIN_LENGTH} characters on a server.`);
    }

    const store = await openKeyStore(config, io, { create: true, exec: deps.keyExec });
    const vault = deps.createVault(store);
    const database = deps.createDatabase();
    const clinicName = flagString(args, 'clinic-name');
    const recoveryCode = await deps.provision(vault, database, adminPassword, clinicName ? { clinic_name: clinicName } : {}, config);
    database.logAudit('VAULT_INIT', 'vault', null, null, `Server vault created with ${store.status().provider}`);

    io.out('');
    io.out('NalamDesk Server is set up. Sign in as "admin" with the password you chose.');
    io.out('');
    io.out(`  Recovery code:  ${recoveryCode}`);
    io.out('');
    io.out('Store the recovery code somewhere safe and offline. It is the only way to open this');
    io.out('vault if its key or this machine is lost. It will not be shown again.');
    const confirmed = await confirmRecovery(vault, io);
    if (!confirmed) {
        io.out('Run `nalamdesk-server recovery confirm` once the code is stored.');
    }
    vault.closeDb();
    return 0;
}

/** Tells a missing file apart from one this account (the service user) cannot read. */
function assertReadable(file: string): void {
    try {
        fs.accessSync(file, fs.constants.R_OK);
    } catch (error: any) {
        if (error?.code === 'ENOENT') throw new Error(`${file} does not exist.`);
        throw new Error(`${file} is not readable by this account. Copy it to a folder the service user can read, such as /tmp, and make it readable.`);
    }
}

function assertNoVault(config: ServerConfig, deps: CliDeps): void {
    const probe = deps.createVault({ status: () => ({ available: true, provider: 'probe' }), protect: (v) => v, unprotect: (v) => v });
    probe.reconcileProvisioning(config.dbPath, config.dataDir);
    if (probe.isSetup(config.dataDir).isSetup) {
        throw new Error(`A vault already exists in ${config.dataDir}. Nothing was changed.`);
    }
}

function assertVaultExists(config: ServerConfig, deps: CliDeps): void {
    const probe = deps.createVault({ status: () => ({ available: true, provider: 'probe' }), protect: (v) => v, unprotect: (v) => v });
    probe.reconcileProvisioning(config.dbPath, config.dataDir);
    if (!probe.isSetup(config.dataDir).isSetup) {
        throw new Error(`There is no vault in ${config.dataDir} to restore over. Use \`nalamdesk-server import <file>\` to set up a server from a backup.`);
    }
}

async function cmdImport(args: ParsedArgs, config: ServerConfig, io: CliIO, deps: CliDeps): Promise<number> {
    const backupPath = args.positional[1];
    if (!backupPath) {
        io.err('Usage: nalamdesk-server import <backup.ndbackup>');
        return 2;
    }
    assertKeyIsStored(config);
    const resolvedBackup = path.resolve(backupPath);
    assertReadable(resolvedBackup);
    fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
    assertNoVault(config, deps);

    let recoveryCode = readSecretFromEnv('NALAMDESK_RECOVERY_CODE', io.env);
    if (recoveryCode === undefined) {
        if (!io.interactive) throw new Error('Set NALAMDESK_RECOVERY_CODE_FILE, or run import in a terminal.');
        recoveryCode = await io.prompt('Recovery code of the clinic that made this backup: ', { secret: true });
    }
    recoveryCode = recoveryCode.trim().toUpperCase();
    if (!recoveryCode) throw new Error('The recovery code is required to open the backup.');

    const store = await openKeyStore(config, io, { create: true, exec: deps.keyExec });
    const vault = deps.createVault(store);
    const database = deps.createDatabase();
    try {
        await deps.importBackup(vault, database, resolvedBackup, recoveryCode, store, config);
    } catch (error: any) {
        if (error?.message === 'INVALID_RECOVERY_CODE') {
            throw new Error('INVALID_RECOVERY_CODE: that recovery code does not open this backup. Nothing was changed.');
        }
        if (error?.message === 'LEGACY_DATABASE_ONLY_BACKUP') {
            throw new Error('LEGACY_DATABASE_ONLY_BACKUP: this is an old database-only backup. Make a new backup from the desktop app (Settings, Backups) and import that.');
        }
        throw error;
    }
    try {
        database.setDb(vault.getDb());
        await database.migrate();
        database.logAudit('VAULT_IMPORT', 'vault', null, null,
            `Imported desktop backup ${path.basename(resolvedBackup)}; unlocks with ${store.status().provider}`);
        io.out(`Imported ${path.basename(resolvedBackup)} into ${config.dataDir}.`);
        io.out('Staff sign in with their existing accounts.');
        const freshCode = vault.getPendingRecoveryCode();
        if (freshCode) {
            // An old transition backup: the vault now has a new recovery code.
            io.out('');
            io.out(`  New recovery code:  ${freshCode}`);
            io.out('');
            io.out('This replaces the code you typed. Store it somewhere safe and offline. It will not be shown again.');
            const confirmed = await confirmRecovery(vault, io);
            if (!confirmed) io.out('Run `nalamdesk-server recovery confirm` once the new code is stored.');
        } else {
            io.out('The recovery code is the same one the clinic already has.');
        }
        io.out('Stop using the desktop copy for this clinic now, so records do not split between the two.');
    } finally {
        vault.closeDb();
    }
    return 0;
}

/**
 * The public demo starts from nothing each time: a new vault in an empty data
 * directory, filled with made-up data. Its admin password, recovery code and
 * the doctor's password are random and kept nowhere, so nobody signs in with one.
 */
async function prepareDemoClinic(config: ServerConfig, io: CliIO, deps: CliDeps): Promise<void> {
    const probe = deps.createVault({ status: () => ({ available: true, provider: 'probe' }), protect: (v) => v, unprotect: (v) => v });
    probe.reconcileProvisioning(config.dbPath, config.dataDir);
    if (probe.isSetup(config.dataDir).isSetup) return;
    const secret = () => crypto.randomBytes(24).toString('base64url');
    const store = await openKeyStore(config, io, { create: true, exec: deps.keyExec });
    const vault = deps.createVault(store);
    const database = deps.createDatabase();
    await deps.provision(vault, database, secret(), {}, config);
    await database.seedPublicDemo({ username: PUBLIC_DEMO_USERNAME, password: secret() });
    vault.acknowledgePendingRecoveryCode(vault.getPendingRecoveryCode()!);
    vault.closeDb();
    io.out('Created the public demo clinic.');
}

/** The vault of a server that stores no key: left closed until the clinic unlocks it. */
function lockedVault(config: ServerConfig, deps: CliDeps): { vault: CliVault; database: CliDatabase; store: DeviceKeyStore } {
    const vault = deps.createVault(NO_STORED_KEY);
    vault.reconcileProvisioning(config.dbPath, config.dataDir);
    if (!vault.isSetup(config.dataDir).isSetup) throw new Error('This server has no vault yet.');
    return { vault, database: deps.createDatabase(), store: NO_STORED_KEY };
}

async function cmdStart(config: ServerConfig, io: CliIO, deps: CliDeps): Promise<number> {
    const startsLocked = config.keyProvider.provider === CLINIC_KEY_PROVIDER;
    // The demo makes its own clinic with a key on disk.
    if (startsLocked && io.env['NALAMDESK_DEMO'] === '1') throw new Error('NALAMDESK_DEMO cannot be used with NALAMDESK_KEY_PROVIDER=clinic.');
    if (io.env['NALAMDESK_DEMO'] === '1') fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
    if (!fs.existsSync(config.dataDir)) throw new Error('This server has no vault yet. Run `nalamdesk-server init` first.');
    // Held before the vault opens, so a restore never runs under this server.
    const lock = acquireRunLock(config, deps.openLockDatabase);
    try {
        if (io.env['NALAMDESK_DEMO'] === '1') await prepareDemoClinic(config, io, deps);
        const { vault, database, store } = startsLocked ? lockedVault(config, deps) : await unlock(config, io, deps);
        // A locked vault cannot say whether its code was confirmed.
        if (!startsLocked && vault.getPendingRecoveryCode()) {
            io.err('Warning: the recovery code has not been confirmed. Run `nalamdesk-server recovery confirm`.');
        }
        const server = await deps.startServer(vault, database, store, config, io);
        io.out(`NalamDesk Server listening on ${config.host}:${config.port} (data: ${config.dataDir}).`);
        if (startsLocked) io.out('Locked: this server stores no key. It opens when the clinic unlocks it with its recovery code.');
        await deps.waitForShutdown();
        io.out('Shutting down...');
        await server.close();
        vault.closeDb();
        return 0;
    } finally {
        releaseRunLock(config, lock);
    }
}

const RUN_LOCK = 'server.pid';

function processAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error: any) {
        return error?.code === 'EPERM';
    }
}

// A pid alone cannot tell a running server from a dead one: every container's
// server has the same pid, and after a reboot another program can have it. So
// the holder also keeps an exclusive SQLite lock on OS_LOCK, which the
// operating system drops when the process dies, however it dies. The second
// line of the pid file says its writer held that lock.
const OS_LOCK = 'server.lock';
const HOLDS_OS_LOCK = 'os-lock';

export interface LockDatabase {
    exec(sql: string): unknown;
    close(): void;
}
type OpenLockDatabase = CliDeps['openLockDatabase'];

/** The data folder's OS lock, or null while another process has it. */
function takeOsLock(config: ServerConfig, open: OpenLockDatabase): LockDatabase | null {
    const file = path.join(config.dataDir, OS_LOCK);
    let db: LockDatabase | null = null;
    try {
        db = open(file);
        db.exec('BEGIN EXCLUSIVE');
        fs.chmodSync(file, 0o600);
        return db;
    } catch (error: any) {
        db?.close();
        if (/database is locked/i.test(error?.message ?? '')) return null;
        throw new Error(`Could not lock ${file}: ${error?.message ?? error}`);
    }
}

/** A lock file's pid (null when missing or unreadable) and whether its writer held the OS lock. */
function readRunLock(lock: string): { pid: number | null; osLocked: boolean } {
    try {
        const [first, second] = fs.readFileSync(lock, 'utf8').split('\n');
        const pid = Number.parseInt(first ?? '', 10);
        return { pid: Number.isInteger(pid) && pid > 0 ? pid : null, osLocked: second === HOLDS_OS_LOCK };
    } catch {
        return { pid: null, osLocked: false };
    }
}

/** The pid of a server running on this data directory, if any. */
export function runningServerPid(config: ServerConfig, open: OpenLockDatabase): number | null {
    const { pid, osLocked } = readRunLock(path.join(config.dataDir, RUN_LOCK));
    if (pid === null) return null;
    if (osLocked) {
        const free = takeOsLock(config, open);
        free?.close();
        return free ? null : pid;
    }
    return pid !== process.pid && processAlive(pid) ? pid : null;
}

/**
 * Moves a dead holder's lock aside. If another process reclaimed it and took
 * the lock first, the file moved aside is theirs: it goes back and this
 * process stops.
 */
function reclaimStaleLock(lock: string, deadHolder: number | null, config: ServerConfig): void {
    const aside = `${lock}.stale-${crypto.randomUUID()}`;
    try {
        fs.renameSync(lock, aside);
    } catch {
        return; // Already moved by another process; retry the link.
    }
    const moved = readRunLock(aside).pid;
    if (moved !== deadHolder) {
        try { fs.linkSync(aside, lock); } catch { /* the lock was taken again meanwhile */ }
        fs.rmSync(aside, { force: true });
        throw new Error(`A server or restore${moved ? ` (pid ${moved})` : ''} is already running on ${config.dataDir}.`);
    }
    fs.rmSync(aside, { force: true });
}

/**
 * Takes the data directory's run lock: the OS lock, then the pid file, which
 * older versions also read. The pid is written to a private file first and
 * published with link(), which fails if the lock exists, so the pid file never
 * exists without its pid. A pid file left by a dead holder is reclaimed by
 * renaming it aside.
 */
function acquireRunLock(config: ServerConfig, open: OpenLockDatabase): LockDatabase {
    const lock = path.join(config.dataDir, RUN_LOCK);
    const busy = (pid: number | null) => `A server or restore${pid ? ` (pid ${pid})` : ''} is already running on ${config.dataDir}.`;
    const osLock = takeOsLock(config, open);
    if (!osLock) throw new Error(busy(readRunLock(lock).pid));
    const draft = `${lock}.${process.pid}.${crypto.randomUUID()}`;
    try {
        fs.writeFileSync(draft, `${process.pid}\n${HOLDS_OS_LOCK}\n`, { mode: 0o600 });
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                fs.linkSync(draft, lock);
                return osLock;
            } catch (error: any) {
                if (error?.code !== 'EEXIST') throw error;
            }
            const holder = readRunLock(lock);
            // Having the OS lock proves a holder that used it is gone. An older
            // version's lock only has its pid to go by.
            if (!holder.osLocked) {
                if (holder.pid === null || processAlive(holder.pid)) {
                    throw new Error(`${busy(holder.pid)} If none is, delete ${lock} and try again.`);
                }
            }
            reclaimStaleLock(lock, holder.pid, config);
        }
        throw new Error(`Could not take the run lock in ${config.dataDir}. Try again.`);
    } catch (error) {
        osLock.close();
        throw error;
    } finally {
        fs.rmSync(draft, { force: true });
    }
}

function releaseRunLock(config: ServerConfig, osLock: LockDatabase): void {
    try {
        fs.unlinkSync(path.join(config.dataDir, RUN_LOCK));
    } catch { /* already gone */ }
    osLock.close();
}

function backupStamp(): string {
    return new Date().toISOString().replace(/[:.]/g, '-');
}

async function cmdBackup(args: ParsedArgs, config: ServerConfig, io: CliIO, deps: CliDeps): Promise<number> {
    const out = flagString(args, 'out');
    const destination = out
        ? path.resolve(out)
        : path.join(config.dataDir, 'backups', `nalamdesk-manual-backup-${backupStamp()}.ndbackup`);
    if (fs.existsSync(destination)) throw new Error(`${destination} already exists. Choose a new path.`);
    const { vault, database, store } = await unlock(config, io, deps);
    try {
        const written = await deps.createBackups(vault, database, store, config).createBackupBundle(destination);
        database.logAudit('BACKUP_LOCAL', 'system', null, null, `Created recoverable backup from the CLI: ${path.basename(written)}, by ${consoleActor(io.env)}`);
        io.out(`Wrote ${written}.`);
        io.out('It opens with this vault\'s recovery code. Keep a copy off this machine.');
        return 0;
    } finally {
        vault.closeDb();
    }
}

const RELEASE = /^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/;

/** What whoever changed this server's version (a hosting script, an operator) leaves in the clinic's own audit log. */
async function cmdNoteUpgrade(args: ParsedArgs, config: ServerConfig, io: CliIO, deps: CliDeps): Promise<number> {
    const from = flagString(args, 'from') ?? '';
    const to = flagString(args, 'to') ?? '';
    const outcome = flagString(args, 'outcome');
    if (!RELEASE.test(from) || !RELEASE.test(to) || (outcome !== 'changed' && outcome !== 'returned')) {
        io.err('Usage: nalamdesk-server note-upgrade --from <version> --to <version> --outcome changed|returned');
        return 2;
    }
    const { vault, database } = await unlock(config, io, deps);
    try {
        const what = outcome === 'changed'
            ? `Server version changed from ${from} to ${to}`
            : `Server upgrade from ${from} to ${to} failed; the server and its data were returned to ${from}`;
        database.logAudit('SERVER_UPGRADE', 'system', null, null, `${what}, by ${consoleActor(io.env)}`);
        return 0;
    } finally {
        vault.closeDb();
    }
}

async function readRecoveryCode(io: CliIO, question = 'Recovery code for this backup: '): Promise<string> {
    const fromEnv = readSecretFromEnv('NALAMDESK_RECOVERY_CODE', io.env);
    if (fromEnv !== undefined) return fromEnv.trim().toUpperCase();
    if (!io.interactive) throw new Error('Set NALAMDESK_RECOVERY_CODE_FILE, or run this command in a terminal.');
    return (await io.prompt(question, { secret: true })).trim().toUpperCase();
}

async function cmdRestore(args: ParsedArgs, config: ServerConfig, io: CliIO, deps: CliDeps): Promise<number> {
    const file = args.positional[1];
    if (!file) {
        io.err('Usage: nalamdesk-server restore <backup-file>');
        return 2;
    }
    const bundle = path.resolve(file);
    if (!fs.existsSync(bundle)) throw new Error(`${bundle} does not exist.`);
    fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
    const running = runningServerPid(config, deps.openLockDatabase);
    if (running) throw new Error(`Stop the server (pid ${running}) before restoring.`);
    // Held for the whole restore, so a server cannot start on the vault mid-way.
    const lock = acquireRunLock(config, deps.openLockDatabase);
    try {
        return await restoreUnderLock(bundle, config, io, deps);
    } finally {
        releaseRunLock(config, lock);
    }
}

async function cmdNewKeys(args: ParsedArgs, config: ServerConfig, io: CliIO, deps: CliDeps): Promise<number> {
    assertVaultExists(config, deps);
    const running = runningServerPid(config, deps.openLockDatabase);
    if (running) throw new Error(`Stop the server (pid ${running}) before replacing its keys.`);
    const warning = 'Computers that joined by this server\'s own certificate must join again, and everyone is signed out.';
    if (!args.flags.has('yes')) {
        if (!io.interactive) throw new Error(`${warning} Add --yes to go on.`);
        io.out(warning);
        if ((await io.prompt('Type NEW KEYS to go on: ')).trim() !== 'NEW KEYS') {
            io.out('Nothing was changed.');
            return 1;
        }
    }
    // Held so that a server cannot start on the old keys mid-way.
    const lock = acquireRunLock(config, deps.openLockDatabase);
    try {
        const { vault, database } = await unlock(config, io, deps);
        try {
            deps.replaceKeys(database, config);
            database.logAudit('SERVER_KEYS_REPLACED', 'system', null, null, `Keys replaced from the CLI, by ${consoleActor(io.env)}`);
        } finally {
            vault.closeDb();
        }
    } finally {
        releaseRunLock(config, lock);
    }
    io.out('New keys are made when the server next starts. Then give each computer a new join code.');
    io.out('If a recovery code was stolen too, run `nalamdesk-server recovery new`.');
    return 0;
}

async function restoreUnderLock(bundle: string, config: ServerConfig, io: CliIO, deps: CliDeps): Promise<number> {
    const recoveryCode = await readRecoveryCode(io);

    // Restore replaces a live vault (keeping a snapshot of it); a new server starts from `import`.
    assertVaultExists(config, deps);
    const { vault, database, store } = await unlock(config, io, deps);
    try {
        const result = await deps.createBackups(vault, database, store, config).restoreLocalBackup(bundle, recoveryCode);
        database.logAudit('BACKUP_RESTORE', 'system', null, null, `Restored ${path.basename(bundle)} from the CLI, by ${consoleActor(io.env)}`);
        io.out(`Restored ${bundle}.`);
        if (result.preRestoreSnapshot) io.out(`The previous vault was saved to ${result.preRestoreSnapshot}.`);
        io.out(`The vault now opens with ${store.status().provider} and the backup's recovery code.`);
        io.out('Add any other unlock methods again with `nalamdesk-server key add`.');
        if (readSettings(config.dataDir)) io.out('Remote access is off after a restore. Turn it on again when this is the clinic\'s server.');
        return 0;
    } catch (error: any) {
        if (error?.message === 'INVALID_RECOVERY_CODE') throw new Error('INVALID_RECOVERY_CODE: that recovery code does not open this backup.');
        throw error;
    } finally {
        vault.closeDb();
    }
}

async function cmdStatus(config: ServerConfig, io: CliIO, deps: CliDeps): Promise<number> {
    const probe = deps.createVault({ status: () => ({ available: true, provider: 'probe' }), protect: (v) => v, unprotect: (v) => v });
    // Roll back an interrupted init first, so status never reports a half-made vault.
    probe.reconcileProvisioning(config.dbPath, config.dataDir);
    const state = probe.isSetup(config.dataDir);
    io.out(`Data directory: ${config.dataDir}`);
    io.out(`Vault: ${state.isSetup ? 'set up' : 'not set up'}`);
    io.out(`Key provider: ${config.keyProvider.provider}`);
    io.out(`Listen: ${config.host}:${config.port}`);
    io.out(`Off-site backups: ${config.offsiteBackup ? createOffsiteTarget(config.offsiteBackup).description : 'off'}`);
    return 0;
}

async function cmdKey(args: ParsedArgs, config: ServerConfig, io: CliIO, deps: CliDeps): Promise<number> {
    const action = args.positional[1];
    if (!['list', 'add', 'remove'].includes(action ?? '')) {
        io.err(`Usage: nalamdesk-server key list | key add --provider <${KEY_PROVIDERS.join('|')}> | key remove <slot-id>`);
        return 2;
    }
    const { vault, database } = await unlock(config, io, deps);
    try {
        if (action === 'list') {
            printSlots(io, vault.listKeySlots());
            return 0;
        }
        if (action === 'add') {
            const label = flagString(args, 'label');
            const provider = await newSlotProvider(args, io);
            const store = await buildKeyStore(provider, io, deps.keyExec, { create: true, passphraseEnv: 'NALAMDESK_NEW_PASSPHRASE' });
            const slot = vault.addKeySlot(store, label);
            database.logAudit('KEY_SLOT_ADD', 'vault', null, null, `Added ${slot.provider} unlock method ${slot.id}, by ${consoleActor(io.env)}`);
            io.out(`Added ${slot.provider} slot ${slot.id}.`);
            return 0;
        }
        const id = args.positional[2];
        if (!id) throw new Error('Name the slot to remove. See `nalamdesk-server key list`.');
        const removed = vault.listKeySlots().find((slot) => slot.id === id);
        vault.removeKeySlot(id);
        database.logAudit('KEY_SLOT_REMOVE', 'vault', null, null, `Removed ${removed?.provider ?? 'unknown'} unlock method ${id}, by ${consoleActor(io.env)}`);
        io.out(`Removed slot ${id}.`);
        return 0;
    } finally {
        vault.closeDb();
    }
}

function parseMinutes(args: ParsedArgs): number {
    const raw = flagString(args, 'minutes');
    if (raw === undefined) return JOIN_CODE_DEFAULT_MINUTES;
    const minutes = Number(raw);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > JOIN_CODE_MAX_MINUTES) {
        throw new Error(`--minutes must be a whole number from 1 to ${JOIN_CODE_MAX_MINUTES}.`);
    }
    return minutes;
}

async function cmdJoinCode(args: ParsedArgs, config: ServerConfig, io: CliIO, deps: CliDeps): Promise<number> {
    const minutes = parseMinutes(args);
    const name = flagString(args, 'name');
    const { vault, database } = await unlock(config, io, deps);
    try {
        const admin = deps.createDeviceAdmin(database, config, io.env);
        const issued = admin.issueJoinCode({ deviceName: name ?? null, ttlMs: minutes * 60_000 });
        const forWhom = issued.deviceName ? ` for "${issued.deviceName}"` : '';
        database.logAudit('JOIN_CODE_ISSUE', 'join_codes', null, null, `Issued a join code${forWhom} from the server console by ${consoleActor(io.env)}`);
        io.out(`Join code${forWhom}:`);
        io.out('');
        io.out(`  ${issued.code}`);
        io.out('');
        io.out(`It works once, until ${new Date(issued.expiresAt).toISOString()}. Enter it in NalamDesk on the computer to join.`);
        io.out(issued.pin);
        return 0;
    } finally {
        vault.closeDb();
    }
}

function cmdRemoteAccess(args: ParsedArgs, config: ServerConfig, io: CliIO, deps: CliDeps): number {
    const [, action] = args.positional;
    // `--move <address>` reads as the flag having the address for a value.
    const move = args.flags.get('move');
    const address = args.positional[2] ?? (typeof move === 'string' ? move : undefined);
    if (action === 'on' && address) {
        if (io.env['NALAMDESK_HOSTED'] === '1') throw new Error('A server we host has no remote access: it already has a public address.');
        turnOn(config.dataDir, address, consoleActor(io.env), args.flags.has('move'));
        io.out('Remote access is on. A running server connects within a few seconds.');
        if (args.flags.has('move')) io.out('This computer takes over the clinic\'s name. The one that had it is disconnected.');
        io.out('Check it with `nalamdesk-server remote-access status`, which also shows the name the relay gives this clinic.');
        return 0;
    }
    if (action === 'off') {
        turnOff(config.dataDir, consoleActor(io.env));
        io.out('Remote access is off. A running server disconnects within a few seconds.');
        return 0;
    }
    if (action === 'status') {
        const settings = readSettings(config.dataDir);
        if (!settings?.on) {
            io.out('Remote access is off.');
            return 0;
        }
        io.out(`Relay: ${settings.address}`);
        const state = readState(config.dataDir);
        if (state?.state === 'off' && state.reason) {
            io.out(state.reason);
            return 0;
        }
        if (!state?.on || state.address !== settings.address) {
            io.out('The server has not tried it yet. Is it running?');
            return 0;
        }
        io.out(`This clinic: ${state.name}`);
        io.out(`${state.state} since ${formatTime(state.updatedAt)} (UTC)${state.reason ? `: ${state.reason}` : ''}`);
        return 0;
    }
    io.err('Usage: nalamdesk-server remote-access on <address> [--move] | off | status');
    return 2;
}

async function cmdJoinLink(args: ParsedArgs, config: ServerConfig, io: CliIO, deps: CliDeps): Promise<number> {
    const minutes = parseMinutes(args);
    const name = flagString(args, 'name');
    const { vault, database } = await unlock(config, io, deps);
    try {
        const admin = deps.createDeviceAdmin(database, config, io.env);
        const issued = admin.issueJoinLink({ deviceName: name ?? null, ttlMs: minutes * 60_000 });
        const forWhom = issued.deviceName ? ` for "${issued.deviceName}"` : '';
        database.logAudit('JOIN_LINK_ISSUE', 'join_codes', null, null, `Issued a join link${forWhom} from the server console by ${consoleActor(io.env)}`);
        io.out(`Join link${forWhom}:`);
        io.out('');
        io.out(`  ${issued.link}`);
        io.out('');
        io.out(`It works once, until ${new Date(issued.expiresAt).toISOString()}. Paste it into NalamDesk on the computer to join.`);
        io.out('Whoever holds it can add their computer to your server, so send it only to the person it is for.');
        return 0;
    } finally {
        vault.closeDb();
    }
}

const formatTime = (ms: number | null) => (ms ? new Date(ms).toISOString().replace('T', ' ').slice(0, 16) : '-');

async function cmdDevices(args: ParsedArgs, config: ServerConfig, io: CliIO, deps: CliDeps): Promise<number> {
    const action = args.positional[1];
    if (action !== 'list' && action !== 'revoke') {
        io.err('Usage: nalamdesk-server devices list | devices revoke <id>');
        return 2;
    }
    const id = args.positional[2];
    if (action === 'revoke' && !id) throw new Error('Name the computer to revoke. See `nalamdesk-server devices list`.');
    const { vault, database } = await unlock(config, io, deps);
    try {
        const admin = deps.createDeviceAdmin(database, config, io.env);
        if (action === 'list') {
            const devices = admin.listDevices();
            if (!devices.length) io.out('No computers have joined yet. Run `nalamdesk-server join-code` to add one.');
            for (const device of devices) {
                const state = device.revokedAt ? `revoked ${formatTime(device.revokedAt)}` : `last seen ${formatTime(device.lastSeenAt)}`;
                io.out([device.id, `"${device.name}"`, `joined ${formatTime(device.joinedAt)}`, state, device.lastIp ?? ''].filter(Boolean).join('  '));
            }
            return 0;
        }
        const device = admin.listDevices().find((d) => d.id === id);
        if (!admin.revokeDevice(id!)) {
            io.err(device ? `Computer ${id} is already revoked.` : `No joined computer has the id ${id}.`);
            return 1;
        }
        database.logAudit('DEVICE_REVOKE', 'joined_devices', null, null, `Revoked computer ${id} from the server console by ${consoleActor(io.env)}`);
        io.out(`Revoked ${device ? `"${device.name}" ` : ''}${id}. Its sessions are signed out.`);
        return 0;
    } finally {
        vault.closeDb();
    }
}

/** Cloud backup learns a new recovery code at once. A failure leaves the code confirmed. */
function tellCloudBackup(cloud: CliCloudBackup, io: CliIO): (code: string) => Promise<void> {
    return async (code) => {
        try {
            await cloud.addRecoveryCode(code);
        } catch (error: any) {
            io.err(`Cloud backup did not take the new code: ${error?.message ?? error}`);
            io.err('Run `nalamdesk-server cloud-backup enable` with the new code to resume it.');
        }
    };
}

async function cmdRecovery(args: ParsedArgs, config: ServerConfig, io: CliIO, deps: CliDeps): Promise<number> {
    const action = args.positional[1];
    if (action !== 'confirm' && action !== 'new') {
        io.err('Usage: nalamdesk-server recovery confirm | recovery new');
        return 2;
    }
    if (!io.interactive) throw new Error(`Run \`recovery ${action}\` in a terminal.`);
    const { vault, database, store } = await unlock(config, io, deps);
    try {
        if (action === 'new') {
            const code = await vault.regenerateRecoveryCode();
            io.out('');
            io.out(`  New recovery code:  ${code}`);
            io.out('');
            io.out('Store it somewhere safe and offline. It takes over once you confirm it; backups already');
            io.out('made still open with the code they were made with, so keep the old one until they expire.');
            database.logAudit('RECOVERY_CODE_NEW', 'vault', null, null, `Made a new recovery code, by ${consoleActor(io.env)}`);
        } else if (!vault.getPendingRecoveryCode()) {
            io.out('There is no recovery code waiting for confirmation.');
            return 0;
        }
        const cloud = deps.createCloudBackup(vault, database, store);
        return (await confirmRecovery(vault, io, tellCloudBackup(cloud, io))) ? 0 : 1;
    } finally {
        vault.closeDb();
    }
}

function printCloudStatus(io: CliIO, status: CloudBackupStatus): void {
    if (!status.available) {
        io.out('Cloud backup is not available in this build.');
    } else if (!status.enabled) {
        io.out('Cloud backup is off.');
    } else if (status.status === 'pending') {
        io.out('Cloud backup is on, waiting for NalamDesk to approve this clinic.');
    } else if (status.status === 'revoked') {
        io.out('Cloud backup was turned off for this clinic by NalamDesk.');
    } else if (status.needs) {
        io.out({
            'recovery-code': 'Cloud backup is paused: the recovery code changed. Run `cloud-backup enable` with the new code.',
            reconnect: 'Cloud backup is paused: this computer cannot use its old upload key. Run `cloud-backup enable` again.',
            replaced: 'Cloud backup is paused: another computer now backs up to this clinic\'s folder.'
        }[status.needs]);
    } else {
        io.out('Cloud backup is on. Each daily backup is uploaded.');
    }
    if (status.lastUploadAt) io.out(`Last upload: ${status.lastUploadAt}`);
    if (status.lastError) io.out(`Last problem: ${status.lastError}`);
}

/** Fetches a stored copy. Needs only the recovery code, so it works on a new server. */
async function downloadCloudCopy(args: ParsedArgs, io: CliIO, deps: CliDeps): Promise<number> {
    const number = Number(flagString(args, 'copy') ?? 1);
    const destination = path.resolve(flagString(args, 'out') ?? `nalamdesk-cloud-backup-${backupStamp()}.ndbackup`);
    if (fs.existsSync(destination)) throw new Error(`${destination} already exists. Choose a new path.`);
    const code = await readRecoveryCode(io, 'Recovery code of the clinic: ');
    const cloud = deps.createCloudBackup();
    const copies = await cloud.listCopies(code);
    if (!copies.length) {
        io.err('No copies are stored for this recovery code yet.');
        return 1;
    }
    copies.forEach((copy, index) =>
        io.out(`  ${index + 1}. ${new Date(copy.uploadedAt).toISOString()}  ${(copy.bytes / (1024 * 1024)).toFixed(1)} MB`));
    const chosen = copies[number - 1];
    if (!Number.isInteger(number) || !chosen) throw new Error(`--copy must be a number from 1 to ${copies.length}.`);
    await cloud.download(code, chosen.versionId, destination);
    io.out(`Wrote copy ${number} to ${destination}.`);
    io.out('Open it with `nalamdesk-server import <file>` on a new server, or `restore <file>` over this one.');
    return 0;
}

async function cmdCloudBackup(args: ParsedArgs, config: ServerConfig, io: CliIO, deps: CliDeps): Promise<number> {
    const action = args.positional[1];
    if (action === 'download') return downloadCloudCopy(args, io, deps);
    if (action !== 'status' && action !== 'enable' && action !== 'disable') {
        io.err('Usage: nalamdesk-server cloud-backup status | enable | disable | download');
        return 2;
    }
    const clinicName = flagString(args, 'clinic-name');
    const phone = flagString(args, 'phone');
    if (action === 'enable' && (!clinicName || !phone)) {
        io.err('Usage: nalamdesk-server cloud-backup enable --clinic-name <name> --phone <number>');
        return 2;
    }
    const { vault, database, store } = await unlock(config, io, deps);
    try {
        const cloud = deps.createCloudBackup(vault, database, store);
        if (action === 'status') {
            printCloudStatus(io, await cloud.refresh().catch(() => cloud.status()));
            return 0;
        }
        if (action === 'disable') {
            printCloudStatus(io, cloud.disable());
            database.logAudit('CLOUD_BACKUP_OFF', 'vault', null, null, `Turned cloud backup off, by ${consoleActor(io.env)}`);
            return 0;
        }
        if (!cloud.status().available) throw new Error('Cloud backup is not available in this build.');
        const recoveryCode = await readRecoveryCode(io, 'This clinic\'s recovery code: ');
        const status = await cloud.enable({ recoveryCode, clinicName, phone });
        database.logAudit('CLOUD_BACKUP_ON', 'vault', null, null, `Turned cloud backup on, by ${consoleActor(io.env)}`);
        printCloudStatus(io, status);
        return 0;
    } finally {
        vault.closeDb();
    }
}

export async function runCli(argv: string[], io: CliIO, deps: CliDeps): Promise<number> {
    let args: ParsedArgs;
    try {
        args = parseArgs(argv);
    } catch (error: any) {
        io.err(error.message);
        return 2;
    }
    const command = args.positional[0] ?? 'start';
    if (command === 'help' || args.flags.has('help')) {
        io.out(USAGE);
        return 0;
    }
    let config: ServerConfig | undefined;
    try {
        config = loadServerConfig({ env: io.env, configPath: flagString(args, 'config') });
        switch (command) {
            case 'init': return await cmdInit(args, config, io, deps);
            case 'start': return await cmdStart(config, io, deps);
            case 'status': return await cmdStatus(config, io, deps);
            case 'import': return await cmdImport(args, config, io, deps);
            case 'key': return await cmdKey(args, config, io, deps);
            case 'recovery': return await cmdRecovery(args, config, io, deps);
            case 'backup': return await cmdBackup(args, config, io, deps);
            case 'cloud-backup': return await cmdCloudBackup(args, config, io, deps);
            case 'restore': return await cmdRestore(args, config, io, deps);
            case 'new-keys': return await cmdNewKeys(args, config, io, deps);
            case 'join-code': return await cmdJoinCode(args, config, io, deps);
            case 'join-link': return await cmdJoinLink(args, config, io, deps);
            case 'devices': return await cmdDevices(args, config, io, deps);
            case 'remote-access': return cmdRemoteAccess(args, config, io, deps);
            case 'note-upgrade': return await cmdNoteUpgrade(args, config, io, deps);
            default:
                io.err(`Unknown command "${command}".`);
                io.err(USAGE);
                return 2;
        }
    } catch (error: any) {
        io.err(`Error: ${error?.message ?? error}`);
        return 1;
    } finally {
        if (config && command !== 'start') handDataDirToServiceOwner(config.dataDir, io);
    }
}

/**
 * The launcher keeps root for commands that create a systemd-creds or TPM
 * credential, and sets NALAMDESK_SERVICE_OWNER to the service account's
 * uid:gid. Everything written to the data directory then goes back to that
 * account, so the service can still open the vault.
 */
export function handDataDirToServiceOwner(dataDir: string, io: Pick<CliIO, 'env' | 'err'>, os: {
    getuid(): number | undefined;
    chown(target: string, uid: number, gid: number): void;
} = { getuid: () => process.getuid?.(), chown: fs.lchownSync }): void {
    const owner = /^(\d+):(\d+)$/.exec(io.env['NALAMDESK_SERVICE_OWNER'] ?? '');
    if (!owner || os.getuid() !== 0 || !fs.existsSync(dataDir)) return;
    const uid = Number(owner[1]);
    const gid = Number(owner[2]);
    const chownTree = (target: string) => {
        os.chown(target, uid, gid);
        if (!fs.lstatSync(target).isDirectory()) return;
        for (const entry of fs.readdirSync(target)) chownTree(path.join(target, entry));
    };
    try {
        chownTree(dataDir);
    } catch (error: any) {
        io.err(`Could not give ${dataDir} back to the service account: ${error?.message ?? error}. Run \`chown -R nalamdesk:nalamdesk ${dataDir}\`.`);
    }
}
