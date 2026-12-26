// What `nalamdesk-server` runs on: the real vault, database and API server.
// Used by the CLI (main.ts).
import { DatabaseService } from '../../main/services/DatabaseService';
import { ProvisioningService } from '../../main/services/ProvisioningService';
import { SecurityService } from '../../main/services/SecurityService';
import * as fs from 'fs';
import * as path from 'path';
import Database from 'better-sqlite3-multiple-ciphers';
import { BackupService } from '../../main/services/BackupService';
import type { DeviceKeyStore } from '../../main/services/DeviceKeyStore';
import { buildIdentityPath, readBuildIdentityFile } from '../../main/appVersionInfo';
import { getCloudServiceUrl } from '../../shared/runtime-config';
import { abdmInThisBuild, cloudOffered } from '../../shared/features';
import { ApiServer } from '../app';
import { CLINIC_EVENT_TOPICS, createClinicServices } from '../runtime/clinicServices';
import {
    backupScheduleFollower, createBackupMethods, createBilling, createBillingMethods, createCloudBackup, createCloudBackupMethods, createCloudMethods
} from '../runtime/clinicMethods';
import { CloudBackupService } from '../../main/cloud/CloudBackupService';
import { createVersionMethods, ServerVersionService } from '../runtime/serverVersion';
import { serverReleaseVersion } from '../release-version';
import { ServerAuthStore, TLS_SECRET } from '../auth-store';
import { ensureRelayKeys, forgetKeysForHosting, replaceServerKeys } from '../relay-keys';
import { buildNetworkOptions, issueJoinCode, issueJoinLink } from '../network';
import { readSettings, turnOff } from '../remote/settings';
import {
    describeServingState, pinOptions, readServingState, SERVING_STATE_FILE, servingStateFrom, writeServingState
} from './serving-state';
import type { CliDeps } from './cli';
import { CLINIC_KEY_PROVIDER, type ServerConfig } from './config';
import { ServerLock } from '../server-lock';
import { createOffsiteTarget } from './offsite';
import { RemoteAccess, remoteEndpoint } from '../remote/remote-access';

// dist/server/server/headless → the package root, where releases stamp build-identity.json.
const packageRoot = path.join(__dirname, '..', '..', '..', '..');
export const buildIdentity = readBuildIdentityFile(buildIdentityPath(packageRoot));
export const appVersion = buildIdentity?.version ?? process.env['npm_package_version'] ?? 'unknown';

export function createBackups(vault: SecurityService, database: DatabaseService, store: DeviceKeyStore, config: ServerConfig): BackupService {
    // Backups live in the data directory, with an optional off-site copy (#216).
    return new BackupService(database, vault, config.dataDir, {
        appVersion,
        offsite: config.offsiteBackup ? createOffsiteTarget(config.offsiteBackup) : null,
        // Restore validation must not reconfigure or close the live vault.
        createIsolatedSecurityService: () => new SecurityService(store),
        // A restored copy must not take the clinic's place at the relay until an admin says so.
        onRestoreCommitted: () => turnOff(config.dataDir, 'a restored backup')
    });
}

const backupUrl = () => getCloudServiceUrl('backup', buildIdentity);

export const deps: CliDeps = {
    createCloudBackup: (vault, database, store) => vault && database && store
        ? createCloudBackup(database as unknown as DatabaseService, vault as unknown as SecurityService, store, backupUrl)
        // Listing and downloading need only the recovery code, not a vault.
        : new CloudBackupService({
            baseUrl: backupUrl,
            keyStore: { status: () => ({ available: false, provider: 'none' }), protect: (v) => v, unprotect: (v) => v },
            state: { read: () => null, write: () => undefined }
        }),
    // No busy wait: a lock someone else holds is the answer.
    openLockDatabase: (file) => new Database(file, { timeout: 0 }),
    createVault: (store) => new SecurityService(store),
    createDatabase: () => new DatabaseService() as any,
    provision: (vault, database, adminPassword, clinic, config) =>
        new ProvisioningService(vault as any, database as any).provision(adminPassword, clinic, config.dbPath, config.dataDir),
    createBackups: (vault, database, store, config) =>
        createBackups(vault as unknown as SecurityService, database as unknown as DatabaseService, store, config),
    async importBackup(vault, database, backupPath, recoveryCode, store, config) {
        // Nothing is signed in yet, so the restore has no sessions to end.
        await createBackups(vault as unknown as SecurityService, database as unknown as DatabaseService, store, config)
            .restoreLocalBackup(backupPath, recoveryCode);
    },
    async startServer(vault, database, store, config, io) {
        const db = database as unknown as DatabaseService;
        const secrets = new ServerAuthStore(() => db.rawDb());
        const startsLocked = config.keyProvider.provider === CLINIC_KEY_PROVIDER;
        // Set by our own hosting. It needs the database, so a locked server does it once unlocked.
        const dropHostedKeys = () => {
            if (process.env['NALAMDESK_HOSTED'] === '1') forgetKeysForHosting(secrets);
        };
        if (!startsLocked) dropHostedKeys();
        const network = buildNetworkOptions({
            dataDir: config.dataDir,
            env: process.env,
            startsLocked,
            tlsVault: {
                read: () => secrets.readSecret(TLS_SECRET),
                write: (value) => secrets.writeSecret(TLS_SECRET, value)
            }
        });
        // Cloud pairing, the mailbox, ABDM and scheduled backups run here (#196).
        let api: ApiServer | null = null;
        let remoteAccess: RemoteAccess | null = null;
        const services = createClinicServices({
            db,
            keyStore: store,
            appVersion,
            baseUrl: (audience) => getCloudServiceUrl(audience, buildIdentity),
            abdm: abdmInThisBuild(buildIdentity),
            offered: cloudOffered(buildIdentity, (audience) => getCloudServiceUrl(audience, buildIdentity)),
            // Clients refetch through the API when a topic changes.
            notify: (event) => api?.events.publish(CLINIC_EVENT_TOPICS[event])
        });
        const backups = createBackups(vault as unknown as SecurityService, db, store, config);
        const cloudBackup = createCloudBackup(db, vault as unknown as SecurityService, store, backupUrl);
        // Never sign the public in to a clinic that was not made as the demo.
        if (network.publicDemo && !db.isPublicDemo()) {
            throw new Error('NALAMDESK_DEMO is set, but this vault holds a real clinic. Nothing is served.');
        }
        // Messages are deleted from the cloud once collected, so this waits for an
        // open vault and a server that answers: a version that cannot start takes none.
        const startCollecting = () => {
            if (network.publicDemo) return;
            services.start();
            version.start();
            remoteAccess?.start();
        };
        // With no stored key, nothing opens the database until the clinic unlocks it.
        const lock = startsLocked
            ? new ServerLock(async (recoveryCode) => {
                const security = vault as unknown as SecurityService;
                await security.unlockWithRecoveryCode(recoveryCode, config.dbPath, config.dataDir);
                try {
                    db.setDb(security.getDb());
                    await db.migrate();
                    dropHostedKeys();
                } catch (error) {
                    security.closeDb();
                    throw error;
                }
                // The vault is open by now: a schedule or service that fails to start must not undo that.
                try {
                    backups.initAutomatedBackup();
                    startCollecting();
                } catch (error) {
                    console.error('[Server] Unlocked, but background work did not start:', error);
                }
            })
            : null;
        // Passwords and the recovery code are changed from the admin screens here; the demo keeps its own.
        const security = vault as unknown as SecurityService;
        const accounts = network.publicDemo ? undefined : {
            // A vault with no stored key has nowhere to hold a code until it is confirmed.
            ...(lock ? {} : {
                recovery: {
                    regenerate: () => security.regenerateRecoveryCode(),
                    confirm: async (code: string) => {
                        security.acknowledgePendingRecoveryCode(code);
                        // Cloud backup needs the new code to keep uploading; the change stands without it.
                        await cloudBackup.addRecoveryCode(code).catch((error) =>
                            console.error('[Server] Cloud backup did not take the new recovery code:', error));
                    }
                }
            })
        };
        const server = new ApiServer(db, config.staticPath, undefined, services,
            { ...network, abdm: abdmInThisBuild(buildIdentity), ...(lock ? { lock } : {}), ...(accounts ? { accounts } : {}) });
        api = server;
        if (!network.publicDemo) server.remoteEndpoint = () => remoteEndpoint(config.dataDir, secrets);
        // Off until `remote-access on`; the demo keeps to itself.
        if (!network.publicDemo) {
            remoteAccess = new RemoteAccess({
                dataDir: config.dataDir,
                store: secrets,
                hosted: process.env['NALAMDESK_HOSTED'] === '1',
                accept: (socket) => server.acceptRelayConnection(socket),
                audit: (action, details) => db.logAudit(action, 'server', 0, null, details)
            });
        }
        const version = new ServerVersionService({
            current: serverReleaseVersion(),
            dataDir: config.dataDir,
            audit: (action, userId, details) => db.logAudit(action, 'server', 0, userId, details)
        });
        // The demo keeps to itself: no cloud pairing, mailbox, ABDM or backups.
        if (!network.publicDemo) {
            server.registerServiceMethods(
                {
                    ...createCloudMethods(db, services), ...createBackupMethods(backups), ...createVersionMethods(version),
                    ...createCloudBackupMethods(cloudBackup, backups, db),
                    ...createBillingMethods(createBilling(cloudBackup, () => services.cloudLink.pairing.signingIdentity(),
                        () => getCloudServiceUrl('billing', buildIdentity)), db)
                },
                backupScheduleFollower(backups)
            );
            backups.setCloudTarget(cloudBackup);
            if (!lock) backups.initAutomatedBackup();
        }
        await server.start(config.port, config.host);
        if (!lock) startCollecting();
        // join-code reads this, so codes pin what clients will actually see.
        writeServingState(config.dataDir, servingStateFrom(network));
        if (network.behindProxy) {
            io.out('Serving plain HTTP for a TLS reverse proxy (NALAMDESK_TLS=proxy).');
        } else if (network.tls?.selfSigned) {
            io.out(`Serving HTTPS with a self-signed certificate (SHA-256 ${network.tls.fingerprint256}). Join codes pin it.`);
        } else {
            io.out('Serving HTTPS with the configured certificate.');
        }
        return {
            close: async () => {
                services.stop();
                version.stop();
                remoteAccess?.stop();
                backups.stopSchedules();
                await server.close();
            }
        };
    },
    replaceKeys(database, config) {
        replaceServerKeys(new ServerAuthStore(() => (database as any).rawDb()));
        // The record names the old certificate until the server starts again. The
        // files go too: an older backup restored before then would be served them.
        for (const file of [SERVING_STATE_FILE, path.join('tls', 'server.crt'), path.join('tls', 'server.key')]) {
            fs.rmSync(path.join(config.dataDir, file), { force: true });
        }
    },
    createDeviceAdmin(database, config) {
        const store = new ServerAuthStore(() => (database as any).rawDb());
        return {
            issueJoinCode: (input) => {
                // Pin what the running service serves, not what this shell's environment would build.
                const serving = readServingState(config.dataDir);
                if (!serving) {
                    throw new Error('Start the server once with `nalamdesk-server start`, so the join code can pin the certificate it serves.');
                }
                return { ...issueJoinCode(store, pinOptions(serving), { createdBy: null, ...input }), pin: describeServingState(serving) };
            },
            issueJoinLink: (input) => {
                if (!readSettings(config.dataDir)?.on) {
                    throw new Error('Remote access is off. Turn it on with `nalamdesk-server remote-access on <relay address>`.');
                }
                if (process.env['NALAMDESK_HOSTED'] === '1') throw new Error('A server we host has no remote access.');
                // Made now if the server has not yet: the link names this clinic by them.
                ensureRelayKeys(store, { hosted: false });
                return issueJoinLink(store, remoteEndpoint(config.dataDir, store)!, { createdBy: null, ...input });
            },
            listDevices: () => store.listDevices(),
            revokeDevice: (id) => store.revokeDevice(id, null)
        };
    },
    waitForShutdown: () => new Promise<void>((resolve) => {
        process.once('SIGINT', () => resolve());
        process.once('SIGTERM', () => resolve());
    })
};
