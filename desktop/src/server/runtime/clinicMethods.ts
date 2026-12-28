import type { DatabaseService } from '../../main/services/DatabaseService';
import { BackupService } from '../../main/services/BackupService';
import { BillingService } from '../../main/cloud/BillingService';
import { CloudBackupService, type CloudBackupVault } from '../../main/cloud/CloudBackupService';
import type { SigningIdentity } from '../../main/cloud/SignedCloudClient';
import type { DeviceKeyStore } from '../../main/services/DeviceKeyStore';
import { input, type ClinicMethod } from './cloudMethods';

export * from './cloudMethods';

/**
 * Cloud pairing, online booking and backup methods (#196), shared by the
 * desktop's IPC handlers and the server API so admin screens behave the
 * same from any client. Each method names who may call it; the caller has
 * already authenticated the user.
 */

export interface BackupOperations {
    performBackup(): Promise<void>;
    listSystemBackups(): Promise<unknown[]>;
    getLocalBackupHealth(): Promise<unknown>;
    updateSchedule(type: 'local', time: string): void;
}

/** After a settings save through the API, moves the backup schedule to match. */
export function backupScheduleFollower(backups: BackupOperations): (method: string, args: unknown[]) => void {
    return (method, args) => {
        if (method !== 'saveSettings') return;
        const settings = input(args);
        const local = settings['backup_schedule'];
        if (BackupService.isValidScheduleTime(local)) backups.updateSchedule('local', local);
    };
}

export function createBackupMethods(backups: BackupOperations): Record<string, ClinicMethod> {
    return {
        backupRunNow: {
            access: 'admin',
            async run() {
                await backups.performBackup();
                return { success: true };
            }
        },
        backupList: { access: 'admin', run: () => backups.listSystemBackups() },
        backupGetHealth: { access: 'admin', run: () => backups.getLocalBackupHealth() }
    };
}

/** Desktop IPC channel for each shared backup method. */
export const BACKUP_IPC_CHANNELS: ReadonlyArray<readonly [channel: string, method: string]> = [
    ['backup:runNow', 'backupRunNow'],
    ['backup:listSystemBackups', 'backupList'],
    ['backup:getLocalBackupHealth', 'backupGetHealth']
];

/** Desktop IPC channel for each cloud backup method. */
export const CLOUD_BACKUP_IPC_CHANNELS: ReadonlyArray<readonly [channel: string, method: string]> = [
    ['cloudBackup:status', 'cloudBackupStatus'],
    ['cloudBackup:enable', 'cloudBackupEnable'],
    ['cloudBackup:disable', 'cloudBackupDisable']
];

/** Desktop IPC channel for each billing method. */
export const BILLING_IPC_CHANNELS: ReadonlyArray<readonly [channel: string, method: string]> = [
    ['billing:available', 'billingAvailable'],
    ['billing:status', 'billingStatus'],
    ['billing:checkout', 'billingCheckout']
];

/** Paying for a cloud plan (#404), as the backup folder or the paired computer. */
export function createBilling(
    cloudBackup: Pick<CloudBackupService, 'signingIdentity'>, paired: () => SigningIdentity | null, baseUrl: () => string | null
): BillingService {
    return new BillingService({ baseUrl, identities: () => [cloudBackup.signingIdentity(), paired()] });
}

export function createBillingMethods(billing: BillingService, db: Pick<DatabaseService, 'logAudit'>): Record<string, ClinicMethod> {
    return {
        billingAvailable: { access: 'admin', run: () => billing.available() },
        billingStatus: { access: 'admin', selfFenced: true, run: () => billing.status() },
        billingCheckout: {
            access: 'admin',
            selfFenced: true,
            async run(args, user) {
                const body = input(args);
                const checkout = await billing.checkout(body['plan'], body['period']);
                db.logAudit('BILLING_CHECKOUT', 'vault', 0, user.id, `Started a payment of ${checkout.amount / 100} INR`);
                return checkout;
            }
        }
    };
}

/** Desktop IPC channel for each shared cloud method. */
export const CLOUD_IPC_CHANNELS: ReadonlyArray<readonly [channel: string, method: string]> = [
    ['cloud:getStatus', 'cloudGetStatus'],
    ['cloud:listFacilities', 'cloudListFacilities'],
    ['cloud:requestPairing', 'cloudRequestPairing'],
    ['cloud:cancelPairing', 'cloudCancelPairing'],
    ['cloud:activatePairing', 'cloudActivatePairing'],
    ['cloud:forgetPairing', 'cloudForgetPairing'],
    ['cloud:enableListing', 'cloudEnableListing'],
    ['cloud:disableListing', 'cloudDisableListing'],
    ['cloud:publishSlots', 'cloudPublishSlots'],
    ['cloud:syncNow', 'cloudSyncNow'],
    ['cloud:getPublishedSlots', 'cloudGetPublishedSlots'],
    ['cloud:getBookingProfile', 'cloudGetBookingProfile'],
    ['cloud:saveBookingProfile', 'cloudSaveBookingProfile'],
    ['cloud:decide', 'cloudDecide']
];

/** Private backup to NalamDesk Cloud, over the open vault. */
export function createCloudBackup(
    db: DatabaseService, vault: CloudBackupVault, keyStore: DeviceKeyStore, baseUrl: () => string | null
): CloudBackupService {
    return new CloudBackupService({
        baseUrl,
        keyStore,
        vault,
        state: { read: () => db.getCloudBackupState(), write: (value) => db.saveCloudBackupState(value) }
    });
}

/**
 * Turning cloud backup on takes the recovery code, so a transport without TLS
 * must not carry these (the desktop offers them over IPC only).
 */
export function createCloudBackupMethods(
    cloud: CloudBackupService, backups: BackupOperations, db: Pick<DatabaseService, 'logAudit'>
): Record<string, ClinicMethod> {
    return {
        cloudBackupStatus: {
            access: 'admin',
            selfFenced: true,
            // Approval and a takeover by another computer are only known to the cloud.
            run: () => cloud.refresh().catch(() => cloud.status())
        },
        cloudBackupEnable: {
            access: 'admin',
            selfFenced: true,
            async run(args, user) {
                const body = input(args);
                const status = await cloud.enable({
                    recoveryCode: body['recoveryCode'], clinicName: body['clinicName'], phone: body['phone']
                });
                db.logAudit('CLOUD_BACKUP_ON', 'vault', 0, user.id, 'Turned cloud backup on');
                // The first copy goes now, not at the next scheduled time.
                if (status.status === 'active') void backups.performBackup().catch(() => undefined);
                return status;
            }
        },
        cloudBackupDisable: {
            access: 'admin',
            run(_args, user) {
                const status = cloud.disable();
                db.logAudit('CLOUD_BACKUP_OFF', 'vault', 0, user.id, 'Turned cloud backup off');
                return status;
            }
        }
    };
}
