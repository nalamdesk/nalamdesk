/**
 * Staff on a sealed device: signing in against the accounts in the records, and
 * the same role rules the server applies. The device holds every record, so
 * these are kept by the app and not by the service.
 */
import { AccessPolicy } from '../../main/services/AccessPolicy';
import type { DatabaseService } from '../../main/services/DatabaseService';
import { chooseFacility } from '../../main/services/FacilitySession';
import { ALLOWED_IPC_METHODS } from '../../shared/access';
import { abdmSettingsPatch, abdmSettingsView } from '../../shared/abdm-config';
import { hex } from '../../shared/sealed/bytes';
import { invokeDbMethod } from '../../shared/ipc-db-args';
import { UNUSED_DAYS, unusedDevices } from './device-use';
import { EXPORT_PASSWORD_MIN, sealExport } from './export-file';
import type { SealedDevice } from './sealed-device';
import type { CallHandler } from './calls';
import { CONNECTOR_METHODS, connectorAllows, isConnector, NO_CLOUD } from '../../shared/sealed/connector';

/**
 * What staff may still do without the internet: the day's work at the desk and
 * in the consulting room. Accounts, settings, stock, refunds, merging patients
 * and anything outside the clinic wait for the service.
 */
const SAVES_APART: ReadonlySet<string> = new Set([
    'addToQueue', 'reassessQueueTriage', 'updateQueueStatus', 'updateQueueStatusByPatientId', 'removeFromQueue',
    'saveAppointment', 'transitionAppointment', 'checkInAppointment', 'fulfillAppointment',
    'savePatient', 'saveIdentifier', 'saveVisit', 'beginConsultation', 'saveConsultationProgress', 'completeConsultation',
    'postponeConsultation', 'resumeConsultation', 'beginNextConsultation', 'saveVitals', 'saveAllergy', 'saveCondition',
    'saveMedication', 'createCondition', 'createMedicine', 'cancelPrescription', 'recordPrescriptionPrint',
    'createInvoice', 'recordPayment', 'closeFollowUp', 'saveLabResults'
]);

/** As the server asks: longer for the people who manage everything. */
export const MIN_PASSWORD = { admin: 12, staff: 6 };

export interface SignedIn {
    userId: number;
    facilityId: number;
    name: string;
    role: string;
}

export type SignIn = { staff: SignedIn } | { mustChangePassword: true };

type Verify = (hash: string, password: string) => Promise<boolean>;

export function assertPassword(role: string, password: unknown) {
    const length = role === 'admin' ? MIN_PASSWORD.admin : MIN_PASSWORD.staff;
    if (typeof password !== 'string' || password.length < length) {
        throw new Error(`Use a password of at least ${length} characters`);
    }
}

/** As typed, or else the one account that differs only in capitals and in spaces around it, which a phone's keyboard adds. */
function userNamed(records: DatabaseService, username: string): any {
    const exact = records.getUserByUsername(username);
    if (exact) return exact;
    const plain = (name: string) => name.trim().toLowerCase();
    const alike = records.getUsers().filter((one: any) => plain(one.username) === plain(username)) as any[];
    return alike.length === 1 ? records.getUserByUsername(alike[0].username) : undefined;
}

function activeUser(records: DatabaseService, username: string): any {
    const user: any = userNamed(records, username);
    if (!user || user.active === 0) throw new Error(`There is no account ${username}`);
    return user;
}

function accountOf(records: DatabaseService, userId: number): any {
    const user: any = records.getUsers().find((one: any) => Number(one.id) === userId);
    return user && records.getUserByUsername(user.username);
}

/** The first account: with it the organisation can always be run, so other administrators cannot take it away. */
function rootOf(records: DatabaseService): number {
    const row = (records.rawDb() as any).prepare('SELECT MIN(id) AS id FROM users WHERE org_admin = 1 AND active = 1').get();
    return Number(row?.id);
}

const ROOT_ONLY = 'Only the root user can change the root user\u2019s account.';

/** Whose account a method changes, where it does. */
function accountChanged(method: string, args: unknown[]): number {
    const first = args[0] as any;
    const named = first && typeof first === 'object' ? first : { id: first, userId: first };
    if (['saveUser', 'deleteUser', 'purgeUser'].includes(method)) return Number(named.id);
    if (['setOrgAdmin', 'saveUserOverride', 'deleteUserOverride', 'grantFacilityRole', 'revokeFacilityRole'].includes(method)) return Number(named.userId);
    return NaN;
}

export async function fingerprint(text: string): Promise<string> {
    return hex(new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))));
}

/** Quoted, and never read by a spreadsheet as a formula. */
function csvCell(value: unknown): string {
    const text = String(value ?? '');
    return `"${(/^[=+\-@\t\r]/.test(text) ? `'${text}` : text).replace(/"/g, '""')}"`;
}

/** Whose record a save was for, when it says by number. */
function patientOf(records: DatabaseService, details: string | null): string | null {
    try {
        const [first] = JSON.parse(details || '[]');
        const id = Number(first?.patientId ?? first?.patient_id);
        return id ? (records.getPatientById(id) as any)?.name ?? null : null;
    } catch {
        return null;
    }
}

export class StaffSession {
    /** Does the cloud work of this device, when there is no clinic computer to ask. */
    cloud: CallHandler | null = null;
    /** Told once somebody is signed in, also after a reload. */
    onSignedIn: () => void = () => undefined;
    private who: { userId: number; facilityId: number } | null = null;
    private policy: AccessPolicy | null = null;

    constructor(private readonly device: SealedDevice, private readonly verify: Verify) { }

    /**
     * With `newPassword` when the account was given a temporary one. The
     * screens instead sign in with it and are sent to change it.
     */
    async signIn(username: string, password: string, newPassword?: string, temporaryAllowed = false): Promise<SignIn> {
        this.signOut();
        const result = await this.device.run(async (records): Promise<SignIn> => {
            const user: any = userNamed(records, username);
            if (!user || user.active === 0 || !await this.verify(user.password, password)) {
                throw new Error('Wrong username or password');
            }
            const facility = chooseFacility(records.getUserFacilities(user.id), undefined);
            if (!facility) throw new Error('This account has no access');
            if (user.password_reset_required && !temporaryAllowed) {
                if (newPassword === undefined) return { mustChangePassword: true };
                assertPassword(facility.role, newPassword);
                if (newPassword === password) throw new Error('Choose a password different from the temporary one');
                await records.setOwnPassword(user.id, newPassword);
            }
            return { staff: { userId: Number(user.id), facilityId: facility.id, name: user.name, role: facility.role } };
        });
        if ('staff' in result) {
            const { userId, facilityId } = result.staff;
            this.who = { userId, facilityId };
            // Signing in reads only, so it works without the service; the note of it may not.
            await this.device.run((records) => records.logAudit('LOGIN', 'users', userId, userId, 'Signed in'), { apart: true, userId })
                .catch((error) => console.warn('[sealed] the sign-in was not recorded', error));
            this.onSignedIn();
        }
        return result;
    }

    signOut() {
        this.who = null;
    }

    /** Changes with the password, which ends what was kept for a reload. */
    async stamp(): Promise<string> {
        return this.device.run(async (records) => {
            this.roleIn(records);
            return fingerprint(accountOf(records, this.who!.userId)?.password ?? '');
        });
    }

    /**
     * Signs the same person back in after the page was reloaded. The caller has
     * checked that the page holds their session; this checks that the account
     * may still be used as it was.
     */
    async restore(userId: number, facilityId: number, stamp: string): Promise<boolean> {
        const stands = await this.device.run(async (records) => {
            const account = accountOf(records, userId);
            return !!account && account.active !== 0
                && !!records.getFacilityRole(userId, facilityId) && await fingerprint(account.password) === stamp;
        });
        if (stands) {
            this.who = { userId, facilityId };
            this.onSignedIn();
        }
        return stands;
    }

    get current(): { userId: number; facilityId: number } | null {
        return this.who && { ...this.who };
    }

    /** Who is signed in, as the screens show them. */
    async profile() {
        return this.device.run((records) => {
            const role = this.roleIn(records);
            const user: any = records.getUsers().find((one: any) => Number(one.id) === this.who!.userId);
            const own: any = records.getUserByUsername(user.username);
            return {
                user: {
                    id: Number(own.id), username: String(own.username), name: String(own.name), role,
                    password_reset_required: own.password_reset_required ? 1 : 0, is_root: Number(own.id) === rootOf(records)
                },
                facilityId: this.who!.facilityId,
                facilities: records.getUserFacilities(this.who!.userId)
            };
        });
    }

    /** A wrong password goes in the access log, as on a server. */
    async recordFailedSignIn(username: string): Promise<void> {
        await this.device.run((records) => {
            const user: any = userNamed(records, username);
            if (user) records.logAudit('LOGIN_FAILED', 'users', user.id, user.id, 'Wrong password');
        }, { apart: true }).catch((error) => console.warn('[sealed] the failed sign-in was not recorded', error));
    }

    async switchFacility(facilityId: number): Promise<{ facilityId: number; role: string }> {
        const found = await this.device.run((records) => {
            this.roleIn(records);
            return records.getUserFacilities(this.who!.userId).find((facility) => facility.id === facilityId);
        });
        if (!found) throw new Error('NO_FACILITY_ACCESS');
        this.who = { userId: this.who!.userId, facilityId };
        return { facilityId, role: found.role };
    }

    async changeOwnPassword(current: string, next: string): Promise<void> {
        await this.device.run(async (records) => {
            const role = this.roleIn(records);
            const { userId } = this.who!;
            await this.assertOwnPassword(records, current);
            assertPassword(records.isOrgAdmin(userId) ? 'admin' : role, next);
            if (next === current) throw new Error('PASSWORD_UNCHANGED');
            await records.setOwnPassword(userId, next);
            records.logAudit('PASSWORD_CHANGED', 'users', userId, userId, 'Changed their own password');
        });
    }

    /** From the screens, which name the account by id and ask for the administrator's own password. */
    async resetPasswordById(target: number, adminPassword: string, temporary: string): Promise<void> {
        const username = await this.device.run(async (records) => {
            if (this.roleIn(records) !== 'admin') throw new Error('FORBIDDEN');
            await this.assertOwnPassword(records, adminPassword);
            const user: any = records.getUsers().find((one: any) => Number(one.id) === target);
            if (!user) throw new Error('ACCESS_DENIED');
            return String(user.username);
        });
        await this.resetPassword(username, temporary);
    }

    private async assertOwnPassword(records: DatabaseService, password: string): Promise<void> {
        if (!await this.ownPasswordIs(records, password)) throw new Error('INVALID_CREDENTIALS');
    }

    private async ownPasswordIs(records: DatabaseService, password: string): Promise<boolean> {
        const user: any = records.getUsers().find((one: any) => Number(one.id) === this.who!.userId);
        const own: any = user && records.getUserByUsername(user.username);
        return !!own && await this.verify(own.password, password);
    }

    /**
     * Making an administrator asks for the acting one's password, so that a
     * session left open cannot make a second one with a password of its choosing.
     */
    private async cleared(records: DatabaseService, method: string, args: unknown[]): Promise<unknown[]> {
        const first = args[0];
        if (!first || typeof first !== 'object') return args;
        const { adminPassword, ...input } = first as Record<string, unknown>;
        // The list leaves out the admin flag, which a deactivated account keeps.
        const flags = (id: unknown): any => {
            const found: any = records.getUsers().find((one: any) => Number(one.id) === Number(id));
            return found && records.getUserByUsername(found.username);
        };
        let makesAdmin = false;
        if (method === 'saveUser') {
            const current = input['id'] ? flags(input['id']) : undefined;
            makesAdmin = current?.org_admin === 1
                // Deactivating keeps the flag, so making someone active gives it back.
                ? current.active !== 1 && ![0, false, '0'].includes(input['active'] as never)
                : String(input['role'] ?? '').trim().toLowerCase() === 'admin';
        } else if (method === 'setOrgAdmin') {
            const wanted = input['orgAdmin'];
            makesAdmin = (wanted === true || wanted === 1 || wanted === '1') && !records.isOrgAdmin(Number(input['userId']));
        }
        if (makesAdmin) {
            if (!records.isOrgAdmin(this.who!.userId)) throw new Error('FORBIDDEN');
            if (method === 'saveUser' && !input['id']) assertPassword('admin', input['password']);
            if (typeof adminPassword !== 'string' || !adminPassword) throw new Error('ADMIN_PASSWORD_REQUIRED');
            await this.assertOwnPassword(records, adminPassword);
        }
        return [input, ...args.slice(1)];
    }

    /** Everything the clinic holds, as a file only the password opens. */
    async exportRecords(password: string): Promise<Uint8Array> {
        if (password.length < EXPORT_PASSWORD_MIN) throw new Error(`Use a password of at least ${EXPORT_PASSWORD_MIN} characters`);
        // Written first, so that the file says it was made.
        await this.device.run((records) => this.logAsAdmin(records, 'RECORDS_EXPORTED', 'Exported the records'));
        return sealExport(password, await this.device.copy());
    }

    /** Who did what, as a spreadsheet: the clinic's to keep, since nobody else can read it. */
    async accessLog(): Promise<string> {
        return this.device.run((records) => {
            this.logAsAdmin(records, 'ACCESS_LOG_EXPORTED', 'Downloaded the access log');
            // SQLite reads a negative limit as none.
            const rows = records.getAuditLogs(-1) as Array<Record<string, unknown>>;
            const columns = ['timestamp', 'actor_name', 'action', 'table_name', 'record_id', 'details', 'device_id'];
            return [columns, ...rows.map((row) => columns.map((column) => row[column]))]
                .map((cells) => cells.map(csvCell).join(',') + '\r\n').join('');
        });
    }

    private logAsAdmin(records: DatabaseService, action: string, details: string) {
        if (this.roleIn(records) !== 'admin') throw new Error('Only an administrator can do that');
        records.logAudit(action, 'users', this.who!.userId, this.who!.userId, details);
    }

    /** An administrator gives someone who forgot theirs a temporary password. */
    async resetPassword(username: string, temporary: string): Promise<void> {
        await this.device.run(async (records) => {
            if (this.roleIn(records) !== 'admin') throw new Error('Only an administrator can do that');
            const { userId } = this.who!;
            const user = activeUser(records, username);
            if (Number(user.id) === userId) throw new Error('This is your own account');
            if (Number(user.id) === rootOf(records)) throw new Error('Only the root user can change its password. If it is forgotten, use a recovery code.');
            assertPassword(Number(user.org_admin) === 1 ? 'admin' : 'staff', temporary);
            await records.setTemporaryPassword(user.id, temporary);
            records.logAudit('PASSWORD_RESET', 'users', user.id, userId, `Reset the password of ${user.username}`);
        });
    }

    /**
     * For an administrator who forgot theirs. Nobody is signed in, so the
     * caller must first have checked the clinic's recovery code.
     */
    async replaceAdminPassword(username: string, password: string): Promise<void> {
        this.signOut();
        assertPassword('admin', password);
        await this.device.run(async (records) => {
            const user = activeUser(records, username);
            if (Number(user.org_admin) !== 1) throw new Error('That account is not an administrator');
            await records.setOwnPassword(user.id, password);
            records.logAudit('PASSWORD_RESET', 'users', user.id, user.id, 'Replaced with a recovery code');
        });
    }

    /** Saves that did not fit: an administrator sees them all, others their own. */
    async review() {
        return this.device.run((records) => {
            const role = this.roleIn(records);
            const users = new Map(records.getUsers().map((user: any) => [Number(user.id), String(user.name)]));
            return records.getSealedReview()
                .filter((row) => role === 'admin' || row.user_id === this.who!.userId)
                .map((row) => ({ ...row, by: users.get(Number(row.user_id)) ?? null, patient: patientOf(records, row.details) }));
        });
    }

    /** Once it has been entered again, or is not wanted. */
    async closeReview(id: number): Promise<void> {
        const mine = (await this.review()).some((row) => row.id === id);
        if (!mine) throw new Error('FORBIDDEN');
        const userId = this.who!.userId;
        await this.device.run((records) => records.closeSealedReview(id, userId), { apart: true, userId });
    }

    /** What staff call each device. Kept in the records, so only the clinic reads it. */
    async deviceNames(): Promise<Record<string, string>> {
        return this.device.run((records) => {
            this.roleIn(records);
            return records.getSealedDeviceNames();
        });
    }

    async nameDevice(device: string, label: string): Promise<void> {
        const name = String(label).trim().slice(0, 40);
        if (!name) throw new Error('Give the device a name');
        await this.device.run((records) => {
            if (this.roleIn(records) !== 'admin') throw new Error('Only an administrator can do that');
            if (!this.approved(device)) throw new Error('That device is not one of the organisation\u2019s');
            const { userId } = this.who!;
            // So that the right one can be told apart when removing a device.
            const taken = Object.entries(records.getSealedDeviceNames())
                .some(([id, other]) => id !== device && this.approved(id) && other.toLowerCase() === name.toLowerCase());
            if (taken) throw new Error('Another device already has that name');
            records.saveSealedDeviceName(device, name, userId);
            records.logAudit('DEVICE_NAMED', 'users', userId, userId, `Named ${device} ${name}`);
        });
    }

    /**
     * A new recovery code opens everything from then on, and sets a new password
     * for any administrator. So only the root user makes them, or another could
     * take that account over, and with the password, not only a session left open.
     */
    async assertMayReplaceRecovery(password: string): Promise<void> {
        await this.device.run(async (records) => {
            this.roleIn(records);
            if (this.who!.userId !== rootOf(records)) throw new Error('Only the root user can make new recovery codes');
            if (!await this.ownPasswordIs(records, password)) throw new Error('That is not your password');
        });
    }

    async isRoot(): Promise<boolean> {
        return this.device.run((records) => {
            this.roleIn(records);
            return this.who!.userId === rootOf(records);
        });
    }

    async noteDeviceAllowed(device: string): Promise<void> {
        await this.device.run((records) => this.logAsAdmin(records, 'DEVICE_ALLOWED', `Allowed ${device}`));
    }

    /** Removes the devices nobody has opened for a long time, if an administrator is signed in. */
    async removeUnused(): Promise<void> {
        if (!this.who || await this.role() !== 'admin') return;
        for (const id of await unusedDevices(this.device)) {
            await this.device.removeDevice(id);
            await this.device.run((records) => this.logAsAdmin(records, 'DEVICE_REMOVED', `Removed ${id}: not opened for ${UNUSED_DAYS} working days`));
        }
    }

    async noteRecoveryReplaced(): Promise<void> {
        await this.device.run((records) => this.logAsAdmin(records, 'RECOVERY_CODE_REPLACED', 'Replaced the recovery codes'));
    }

    /** The clinic computer chosen for ABDM and online booking, and whether it has since been removed. */
    async connector(): Promise<{ device: string; label: string; removed: boolean } | null> {
        const chosen = await this.device.run((records) => {
            this.roleIn(records);
            return records.getSealedConnector();
        });
        return chosen && { ...chosen, removed: !this.approved(chosen.device) };
    }

    /** By an administrator, once the computer has been approved as a device. */
    async chooseConnector(device: string, label: string): Promise<void> {
        await this.device.run((records) => {
            if (this.roleIn(records) !== 'admin') throw new Error('Only an administrator can do that');
            if (!isConnector(device) || !this.approved(device)) throw new Error('That computer has not been approved');
            const { userId } = this.who!;
            const name = String(label).trim().slice(0, 60) || 'Clinic computer';
            records.saveSealedConnector(device, name, userId);
            records.logAudit('CLINIC_COMPUTER_CHOSEN', 'users', userId, userId, `Chose ${name} (${device})`);
        });
    }

    /** Stops using the clinic computer, and removes it from the clinic's devices. */
    async removeConnector(): Promise<void> {
        const chosen = await this.device.run((records) => {
            if (this.roleIn(records) !== 'admin') throw new Error('Only an administrator can do that');
            const found = records.getSealedConnector();
            if (!found) return null;
            const { userId } = this.who!;
            records.clearSealedConnector();
            records.logAudit('CLINIC_COMPUTER_REMOVED', 'users', userId, userId, `Stopped using ${found.label} (${found.device})`);
            return found;
        });
        // Only ever a clinic computer's own device, never the one in use here.
        if (chosen && isConnector(chosen.device) && this.approved(chosen.device)) await this.device.removeDevice(chosen.device);
    }

    private approved(device: string): boolean {
        return Object.prototype.hasOwnProperty.call(this.device.devices.current, device);
    }

    /** The role now, so that a change made on another device counts at once. */
    private roleIn(records: DatabaseService): string {
        const role = this.who && records.getFacilityRole(this.who.userId, this.who.facilityId);
        if (!role) throw new Error('Sign in first');
        return role;
    }

    async role(): Promise<string> {
        return this.device.run((records) => this.roleIn(records));
    }

    async requireAdmin() {
        if (await this.role() !== 'admin') throw new Error('Only an administrator can do that');
    }

    private policyFor(records: DatabaseService): AccessPolicy {
        return this.policy ??= new AccessPolicy({
            getRoles: () => records.getAllRoles(),
            getAllOverrides: () => records.getAllOverrides() as any
        });
    }

    /** One of the clinic computer's methods: the role is checked here, and again there. */
    private async askConnector(method: string, args: unknown[]): Promise<unknown> {
        const asked = await this.device.run((records) => {
            const role = this.roleIn(records);
            const access = CONNECTOR_METHODS[method];
            const allowed = access === 'policy'
                ? this.policyFor(records).allows(role, method, this.who!.userId)
                : connectorAllows(access, role);
            if (!allowed) {
                records.auditDenial({ user: { id: this.who!.userId, role }, method, channel: 'ipc' });
                return { refused: true as const };
            }
            return { refused: false as const, to: records.getSealedConnector()?.device };
        });
        if (asked.refused) throw new Error('Your role does not allow that');
        if (asked.to) return this.device.ask(asked.to, method, args, this.who!);
        // With no clinic computer, whichever device is asked does it itself.
        if (!this.cloud) throw new Error(NO_CLOUD);
        return this.cloud({ method, args, actor: { ...this.who! }, from: this.device.id });
    }

    /**
     * The facility's ABDM settings are in the records; how the connection
     * stands is the clinic computer's to say, and it may be off.
     */
    private async abdmConfig(): Promise<unknown> {
        const settings = await this.device.run((records) => {
            const role = this.roleIn(records);
            if (!this.policyFor(records).allows(role, 'abdmGetConfig', this.who!.userId)) {
                throw new Error('Your role does not allow that');
            }
            return records.getSettings();
        });
        const view = { ...abdmSettingsView(settings), mock: false, forced_mock: !!(settings as any)?.abdm_mock, paired: false, paired_hfr_id: '' };
        try {
            const there = await this.askConnector('abdmGetConfig', []) as Record<string, unknown>;
            const { mock, forced_mock, paired, paired_hfr_id } = there;
            return { ...view, mock, forced_mock, paired, paired_hfr_id };
        } catch (error: any) {
            return { ...view, unavailable: String(error?.message ?? error) };
        }
    }

    /**
     * A patient linking records from their app is read a code at the desk. The
     * clinic computer holds it, so it is asked for and never saved.
     */
    private async withLinkCodes(items: any[]): Promise<unknown[]> {
        if (!['doctor', 'receptionist', 'admin'].includes(await this.role())) return items;
        let unavailable: string | undefined;
        const shown: unknown[] = [];
        for (const item of items) {
            if (item.kind !== 'hip-link-otp') {
                shown.push(item);
                continue;
            }
            let waiting: any = {};
            try { waiting = JSON.parse(item.payload || '{}'); } catch { /* shown without a name */ }
            let linkCode: unknown = null;
            const live = !(Date.parse(waiting.expiresAt) <= Date.now());
            if (live && !unavailable) {
                try {
                    linkCode = await this.askConnector('abdmHipLinkCode', [item.request_id]);
                } catch (error: any) {
                    unavailable = String(error?.message ?? error);
                }
            }
            shown.push({ ...item, linkPatient: waiting.patientName ?? null, linkCode, ...(live && unavailable ? { linkUnavailable: unavailable } : {}) });
        }
        return shown;
    }

    /** A pasted recipient key is read by the clinic computer before it is saved. */
    private async recipientKey(method: string, args: unknown[]): Promise<((input: string) => unknown) | undefined> {
        const key = String((args[0] as any)?.recipient_key ?? '').trim();
        if (method !== 'abdmSaveConfig' || !key) return undefined;
        const read = await this.askConnector('abdmReadRecipientKey', [key]);
        return () => read;
    }

    /** One of the records methods, if this person's role allows it. */
    async call(method: string, args: unknown[]): Promise<unknown> {
        if (method === 'abdmGetConfig') return this.abdmConfig();
        if (Object.prototype.hasOwnProperty.call(CONNECTOR_METHODS, method)) return this.askConnector(method, args);
        const parseKey = await this.recipientKey(method, args);
        let denied: { id: number; role: string } | null = null;
        const answered = this.device.run(async (records) => {
            const role = this.roleIn(records);
            const { userId } = this.who!;
            if (!ALLOWED_IPC_METHODS.includes(method) || !this.policyFor(records).allows(role, method, userId)) {
                denied = { id: userId, role };
                throw new Error('Your role does not allow that');
            }
            if (accountChanged(method, args) === rootOf(records) && userId !== rootOf(records)) throw new Error(ROOT_ONLY);
            const cleared = await this.cleared(records, method, args);
            const input = cleared[0] as any;
            if (method === 'saveUser' && !input?.id) assertPassword(String(input?.role).toLowerCase(), input?.password);
            // ABDM's own names for two writes, as a server takes them.
            const payload = (cleared[0] || {}) as Record<string, any>;
            if (method === 'abdmSaveConfig') return records.saveSettings(abdmSettingsPatch(payload, parseKey));
            if (method === 'abdmLinkAbha') {
                return records.linkAbhaAddress(payload['patientId'], {
                    abhaAddress: payload['abhaAddress'] ?? null, abhaName: payload['abhaName'] ?? null
                }, userId);
            }
            // The desktop's name for what the records call something else.
            if (method === 'abdmAcceptShareTokenAndCheckIn') {
                return records.acceptShareTokenAndCheckIn(payload['tokenId'] ?? payload['id'], userId);
            }
            if (method === 'abdmHiuGetConsents') return records.getConsents(payload['patientId'] ?? null);
            if (method === 'abdmHiuImportMedication') {
                return records.importExternalMedication(Number(payload['patientId']), {
                    medicine_name: payload['medicine_name'] ?? payload['name'],
                    dosage: payload['dosage'],
                    frequency: payload['frequency'],
                    source: payload['source']
                }, payload['overrideReason'] ?? null, userId);
            }
            if (method === 'abdmGetInbox') return records.getPendingInbox();
            if (method === 'abdmAckInbox') return records.ackInbox(payload['id'], userId);
            const result = await invokeDbMethod(records, method, cleared, this.who!);
            if (method !== 'getUsers') return result;
            const root = rootOf(records);
            return (result as any[]).map((user) => ({ ...user, is_root: Number(user.id) === root }));
        }, SAVES_APART.has(method) ? { apart: true, userId: this.who?.userId, method, args } : {});
        const result = answered.catch(async (error) => {
            // Noted on its own, so that being offline does not hide the refusal.
            const user = denied as { id: number; role: string } | null;
            if (user) {
                await this.device.run((records) => records.auditDenial({ user, method, channel: 'ipc' }))
                    .catch((failed) => console.warn('[sealed] the refusal was not recorded', failed));
            }
            throw error;
        });
        return method === 'abdmGetInbox' ? this.withLinkCodes(await result as any[]) : result;
    }
}
