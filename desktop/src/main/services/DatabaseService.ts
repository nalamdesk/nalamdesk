import { MIGRATIONS, FACILITY_SETTING_COLUMNS } from '../schema/migrations';
import { currentFacilityId, DEFAULT_FACILITY_ID } from '../../shared/request-context';
import { cleanProfile, type BookingProfile } from '../../shared/booking-profile';

export { DEFAULT_FACILITY_ID };

/**
 * Settings readable by admins and writable through saveSettings; the
 * allowlist also guards the dynamic SQL. Keychain-protected blobs (the HIU
 * private key) are never in it.
 */
/** Billing documents that draw numbers from facility_sequences (#213). */
type DocumentKind = 'invoice' | 'receipt' | 'refund';

/**
 * A sealed device that saves without internet gives out its own series of
 * numbers meanwhile, so that no two devices can give out the same one.
 */
export interface NumberSeries {
    /** This device's number among the clinic's devices. */
    device: number;
    /** True while it cannot reach the service. */
    apart: boolean;
}

/** Queue tokens below this belong to the shared series; each device has the thousand from its number up. */
export const TOKEN_BAND = 1000;
/** The main facility's original series starts at INV-100001 / RCP-100001. */
const LEGACY_NUMBER_BASE = 100000;
/** Highest number already issued under a prefix: `:prefix` followed only by digits. */
const SEED_INVOICE_SQL = `SELECT COALESCE(MAX(CAST(substr(number, :tail) AS INTEGER)), 0) AS top FROM invoices
    WHERE substr(number, 1, :width) = :prefix AND substr(number, :tail) <> '' AND substr(number, :tail) NOT GLOB '*[^0-9]*'`;
const SEED_RECEIPT_SQL = `SELECT COALESCE(MAX(CAST(substr(receipt_no, :tail) AS INTEGER)), 0) AS top FROM payments
    WHERE substr(receipt_no, 1, :width) = :prefix AND substr(receipt_no, :tail) <> '' AND substr(receipt_no, :tail) NOT GLOB '*[^0-9]*'`;

const SETTINGS_COLUMNS = ['clinic_name', 'doctor_name', 'logo_path', 'license_key',
    'drive_tokens', 'cloud_clinic_id', 'cloud_api_key', 'cloud_enabled',
    'drive_client_id', 'drive_client_secret', 'local_backup_path',
    'backup_schedule', 'cloud_backup_schedule', 'mrn_prefix', 'consultation_fee',
    'abdm_mock', 'abdm_hip_id', 'abdm_counter_id',
    'abdm_hfr_id', 'abdm_hpr_id', 'abdm_hip_endpoint', 'abdm_recipient_key',
    'abdm_hiu_public_key', 'standards_mode', 'organisation_name'];
import type { CloudDeviceRow } from '../cloud/DeviceIdentity';
import type { AbdmInboxRow } from '../cloud/AbdmInbox';
import * as catalog from '../catalog/catalogStore';
import { createHash } from 'node:crypto';
import { assertValidVitals, DEFAULT_VITAL_UNITS, evaluateVitalsAbnormalities } from '../../shared/vitals-validator';
import { normalizeAbhaNumber, validateAbhaNumber, validateIdentifier } from '../../shared/patient-identifiers';
import { durationEndDate } from '../../shared/clinical-timing';
import { localDateISO } from '../../shared/local-date';
import { currentAuditDeviceId } from './AuditContext';
import { FacilityAdmin, assertAccountRemovalAllowed, assertAdminDemotionAllowed, grantNewUserRole } from './FacilityAdmin';
import { finalizeRxLines, formatRxIssues, rxLinesKey, sameRxOrder, type FinalRxLine } from '../../shared/prescription-order';
import { flagResult, parseLabNumber } from '../../shared/lab-catalog';
import { clearDemoClinic, seedDemoClinic, type DemoClinicSnapshot } from './demoClinic';
import { medicineMatchesAllergy, type AllergyMedicine } from '../../shared/allergy-match';

export class DatabaseService {
    private db: any;
    private fenced = false;
    private inFlight = 0;
    private drain: Array<() => void> = [];

    setDb(db: any) {
        this.db = db;
    }

    /** Set only on a sealed device that saves without internet. */
    series: NumberSeries | null = null;

    // Organisation admin (#214): facilities, departments, per-facility roles.
    private readonly facilityAdmin = new FacilityAdmin(() => this.db,
        (action, table, recordId, userId, details) => this.logAudit(action, table, recordId, userId, details));

    getFacilityAdmin(actingUserId?: number) { return this.facilityAdmin.getFacilityAdmin(actingUserId); }
    saveFacility(input: unknown, actingUserId?: number) { return this.facilityAdmin.saveFacility(input, actingUserId); }
    setFacilityActive(input: unknown, actingUserId?: number) { return this.facilityAdmin.setFacilityActive(input, actingUserId); }
    saveDepartment(input: unknown, actingUserId?: number) { return this.facilityAdmin.saveDepartment(input, actingUserId); }
    setDepartmentActive(input: unknown, actingUserId?: number) { return this.facilityAdmin.setDepartmentActive(input, actingUserId); }
    grantFacilityRole(input: unknown, actingUserId?: number) { return this.facilityAdmin.grantFacilityRole(input, actingUserId); }
    revokeFacilityRole(input: unknown, actingUserId?: number) { return this.facilityAdmin.revokeFacilityRole(input, actingUserId); }
    setOrgAdmin(input: unknown, actingUserId?: number) { return this.facilityAdmin.setOrgAdmin(input, actingUserId); }

    /** The facility the current request runs in (#195). */
    private facilityId(): number {
        return currentFacilityId();
    }

    /**
     * The user's role at a facility: their grant there, or `admin` for an
     * organisation admin. Null when they have no access (inactive user,
     * inactive facility, or no grant).
     */
    getFacilityRole(userId: number, facilityId: number): string | null {
        const row = this.db.prepare(`SELECT u.org_admin, u.active, r.role
            FROM users u
            JOIN facilities f ON f.id = ? AND f.active = 1
            LEFT JOIN user_facility_roles r ON r.user_id = u.id AND r.facility_id = f.id
            WHERE u.id = ?`).get(Number(facilityId), Number(userId)) as any;
        if (!row || row.active === 0) return null;
        if (Number(row.org_admin) === 1) return 'admin';
        // Admin is organisation-wide: a facility grant never makes someone admin.
        if (row.role === 'admin') return null;
        return row.role || null;
    }

    /** True for an active organisation admin: the people who manage the whole server. */
    isOrgAdmin(userId: number): boolean {
        const row = this.db.prepare('SELECT org_admin, active FROM users WHERE id = ?').get(Number(userId)) as any;
        return !!row && row.active !== 0 && Number(row.org_admin) === 1;
    }

    /** Facilities the user can work in, with their role at each. */
    getUserFacilities(userId: number): Array<{ id: number; code: string; name: string; kind: string; role: string }> {
        const user = this.db.prepare('SELECT org_admin, active FROM users WHERE id = ?').get(Number(userId)) as any;
        if (!user || user.active === 0) return [];
        if (Number(user.org_admin) === 1) {
            return this.db.prepare(`SELECT id, code, name, kind, 'admin' AS role FROM facilities
                WHERE active = 1 ORDER BY id`).all();
        }
        return this.db.prepare(`SELECT f.id, f.code, f.name, f.kind, r.role FROM user_facility_roles r
            JOIN facilities f ON f.id = r.facility_id AND f.active = 1
            WHERE r.user_id = ? AND r.role <> 'admin' ORDER BY f.id`).all(Number(userId));
    }

    /** Refuses a write to a row another facility owns, even for a valid id. */
    private assertSameFacility(row: any, what: string): void {
        if (row && Number(row.facility_id ?? DEFAULT_FACILITY_ID) !== this.facilityId()) {
            throw new Error(`${what} belongs to another facility.`);
        }
    }

    /** The open database handle, or undefined before the vault unlocks. */
    rawDb(): any {
        return this.db;
    }

    beginWork(): void {
        if (this.fenced) throw new Error('RESTORE_IN_PROGRESS');
        this.inFlight++;
    }

    endWork(): void {
        if (this.inFlight > 0) this.inFlight--;
        if (this.inFlight === 0) {
            const waiters = this.drain.splice(0);
            for (const done of waiters) done();
        }
    }

    async fence(timeoutMs = 10_000): Promise<void> {
        this.fenced = true;
        if (this.inFlight === 0) return;
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
                const index = this.drain.indexOf(onIdle);
                if (index >= 0) this.drain.splice(index, 1);
                reject(new Error('RESTORE_DRAIN_TIMEOUT'));
            }, timeoutMs);
            const onIdle = () => {
                clearTimeout(timer);
                resolve();
            };
            this.drain.push(onIdle);
        });
    }

    unfence(): void {
        this.fenced = false;
    }

    async runWork<T>(work: () => T | Promise<T>): Promise<T> {
        this.beginWork();
        try { return await work(); }
        finally { this.endWork(); }
    }

    /** The schema version this build migrates to. */
    static latestSchemaVersion(): number {
        return MIGRATIONS.reduce((max, migration) => Math.max(max, migration.version), 0);
    }

    /**
     * Snapshot taken before migrating. Written to a temp file and renamed into
     * place, so a failed snapshot never removes the previous good one; the
     * previous snapshot is kept as `.bak.prev`.
     */
    private async createBackup(dbName: string) {
        if (!dbName || dbName === ':memory:') return;
        const fs = require('node:fs');
        const backupName = `${dbName}.bak`;
        const temp = `${backupName}.tmp`;
        fs.rmSync(temp, { force: true });
        console.log(`[DB] Backing up before migrating to ${backupName}...`);
        try {
            try {
                // VACUUM INTO needs a target that does not exist yet.
                this.db.prepare('VACUUM INTO ?').run(temp);
            } catch (e: any) {
                console.warn('[DB] VACUUM INTO failed during migration backup, trying the backup API...', e);
                fs.rmSync(temp, { force: true });
                if (typeof this.db.backup !== 'function') throw e;
                await this.db.backup(temp);
            }
            if (!fs.existsSync(temp) || fs.statSync(temp).size === 0) throw new Error('The backup file is empty.');
            if (fs.existsSync(backupName)) fs.renameSync(backupName, `${backupName}.prev`);
            fs.renameSync(temp, backupName);
        } finally {
            fs.rmSync(temp, { force: true });
        }
        console.log('[DB] Pre-migration backup complete.');
    }

    /** True when the database holds tables, i.e. it is not a brand new file. */
    private hasUserTables(): boolean {
        const row = this.db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master
            WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).get() as any;
        return Number(row?.n || 0) > 0;
    }

    async migrate(options: { skipBackup?: boolean } = {}) {
        if (!this.db) throw new Error('DB not initialized');

        const currentVersion = Number(this.db.pragma('user_version', { simple: true }) || 0);
        const latestVersion = DatabaseService.latestSchemaVersion();
        console.log(`[DB] Current Schema Version: ${currentVersion} (this build: ${latestVersion})`);

        // An older build must not write to a database a newer build has
        // migrated: it does not know the newer tables and rules.
        if (currentVersion > latestVersion) {
            throw new Error(`SCHEMA_TOO_NEW: this database was upgraded by a newer NalamDesk (schema v${currentVersion}; this version understands up to v${latestVersion}). Install the latest NalamDesk to open it.`);
        }

        const pending = currentVersion < latestVersion;
        // Safety: back up before changing the schema. Without a backup the
        // upgrade does not run, so a failed migration always has a way back.
        if (pending && !options.skipBackup && this.hasUserTables()) {
            try {
                await this.createBackup(this.db.name);
            } catch (e: any) {
                console.error('[DB] Pre-migration backup failed; not migrating.', e);
                throw new Error(`MIGRATION_BACKUP_FAILED: could not back up the database before upgrading it (${e?.message ?? e}). Free some disk space and start NalamDesk again.`);
            }
        }

        // Transactional Migration
        const runMigrations = this.db.transaction(() => {
            for (const migration of MIGRATIONS) {
                if (migration.version > currentVersion) {
                    console.log(`[DB] Migrating to v${migration.version}...`);
                    migration.up(this.db);
                    this.db.pragma(`user_version = ${migration.version}`);
                }
            }
        });

        if (pending) {
            try {
                runMigrations();
                console.log(`[DB] Migration complete. Version: ${this.db.pragma('user_version', { simple: true })}`);
            } catch (err) {
                console.error('[DB] MIGRATION FAILED! Rolling back transaction.', err);
                throw err; // Critical failure
            }
        }
        this.repairMissingMrns();
        this.repairStrandedMergeRows();
    }

    /**
     * Crash-window repair: a registration interrupted between INSERT and
     * MRN assignment leaves a NULL-mrn chart. Re-mint on every launch
     * (idempotent: only NULL/empty rows match, rowid-derived so unique).
     */
    private repairMissingMrns(): void {
        try {
            const prefix = String((this.getSettings() as any)?.mrn_prefix || 'ND').trim() || 'ND';
            // Prefix is data, not SQL: quote it as a bound parameter.
            this.db.prepare(`UPDATE patients SET mrn = ? || printf('%06d', 100000 + id)
                WHERE mrn IS NULL OR mrn = ''`).run(prefix + '-');
        } catch (e) {
            console.error('[DB] MRN repair failed:', e);
        }
    }

    /**
     * Charts merged before every patient table was covered still have
     * prescriptions, bills, lab work and the ABHA number on the absorbed
     * chart, where no screen shows them. Moves them to the survivor and
     * records them in the merge ledger, so unmerge returns them. Idempotent.
     */
    private repairStrandedMergeRows(): void {
        try {
            const repair = this.db.transaction(() => {
                const merges = this.db.prepare(`SELECT id, survivor_id, duplicate_id FROM patient_merges
                    WHERE undone_at IS NULL ORDER BY id`).all() as any[];
                if (!Array.isArray(merges)) return;
                for (const merge of merges) {
                    const moved = this.moveChartRows(
                        DatabaseService.LATE_MERGE_TABLES, merge.duplicate_id, merge.survivor_id);
                    const number = this.moveAbhaNumber(merge.duplicate_id, merge.survivor_id);
                    if (number) moved.push(number);
                    this.recordMergeItems(merge.id, moved);
                }
            });
            repair();
        } catch (e) {
            console.error('[DB] Merged chart repair failed:', e);
        }
    }

    private moveChartRows(tables: { table: string; idColumn: string; where?: string }[],
        fromId: number, toId: number): { table: string; idColumn: string; rowId: number | string }[] {
        const moved: { table: string; idColumn: string; rowId: number | string }[] = [];
        // Table/column identifiers come from the static allowlists,
        // never from caller input; only values are bound parameters.
        for (const { table, idColumn, where } of tables) {
            const rows = this.db.prepare(`SELECT ${idColumn} as rid FROM ${table}
                WHERE patient_id = ?${where ? ` AND ${where}` : ''}`).all(fromId) as any[];
            for (const row of rows) {
                this.db.prepare(`UPDATE ${table} SET patient_id = ? WHERE ${idColumn} = ?`).run(toId, row.rid);
                moved.push({ table, idColumn, rowId: row.rid });
            }
        }
        return moved;
    }

    /** The ledger item keeps the number itself, which is all unmerge needs. */
    private moveAbhaNumber(fromId: number, toId: number) {
        const read = this.db.prepare('SELECT abha_number FROM patients WHERE id = ?');
        const number = (read.get(fromId) as any)?.abha_number;
        if (!number || (read.get(toId) as any)?.abha_number) return null;
        // Clear first: the unique index forbids two rows holding it mid-move.
        this.db.prepare('UPDATE patients SET abha_number = NULL WHERE id = ?').run(fromId);
        this.db.prepare('UPDATE patients SET abha_number = ? WHERE id = ?').run(number, toId);
        return { table: 'patients_abha_number', idColumn: '', rowId: number as string };
    }

    private recordMergeItems(mergeId: number,
        items: { table: string; idColumn: string; rowId: number | string }[]) {
        const addItem = this.db.prepare(`INSERT INTO patient_merge_items
            (merge_id, table_name, id_column, row_id) VALUES (?, ?, ?, ?)`);
        for (const item of items) addItem.run(mergeId, item.table, item.idColumn, String(item.rowId));
    }

    async backupDatabase(destPath: string) {
        if (!this.db) throw new Error('DB not initialized');
        console.log(`[DB] Starting backup to ${destPath}...`);

        // Remove destination if exists (VACUUM INTO requires non-existent target)
        const fs = require('node:fs');
        if (fs.existsSync(destPath)) {
            try { fs.unlinkSync(destPath); } catch (e) { console.warn('Failed to delete existing backup target', e); }
        }

        try {
            // Use VACUUM INTO for encrypted DB compatibility
            this.db.prepare(`VACUUM INTO ?`).run(destPath);
            console.log(`[DB] Backup to ${destPath} completed.`);
        } catch (e: any) {
            console.error('[DB] VACUUM INTO failed, trying fallback to backup API...', e);
            // Fallback (might fail with same error, but worth a shot if VACUUM fails for other reasons)
            await this.db.backup(destPath);
        }
    }

    async ensureAdminUser(password: string) {
        const admin = this.db.prepare('SELECT id FROM users WHERE username = ?').get('admin');
        if (!admin) {
            const hash = await import('argon2').then(a => a.hash(password));
            this.db.prepare('INSERT INTO users (username, password, role, name) VALUES (?, ?, ?, ?)').run('admin', hash, 'admin', 'Administrator');
            console.log('Default admin user created.');
        } else {
            // Existing login credentials are never changed by provisioning or
            // database-key operations. CredentialRotationService owns changes.
            console.log('Administrator already provisioned; login password preserved.');
        }

        // Migration: Add doctor fields to users if missing
        try { this.db.exec(`ALTER TABLE users ADD COLUMN specialty TEXT`); } catch (e) { }
        try { this.db.exec(`ALTER TABLE users ADD COLUMN license_number TEXT`); } catch (e) { }
    }

    // ... existing Settings methods ...

    // Users
    getUsers() {
        return this.db.prepare('SELECT id, username, role, name, active, created_at, designation, mobile, email, joining_date, abdm_hpr_id, license_number, specialty FROM users ORDER BY created_at DESC').all();
    }

    getUserByUsername(username: string) {
        return this.db.prepare('SELECT * FROM users WHERE username = ?').get(username);
    }

    async validateUser(username: string, passwordTry: string) {
        const user = this.getUserByUsername(username);
        if (!user) { console.log('[DB] User not found:', username); return { success: false, error: 'INVALID_CREDENTIALS' }; }
        if (user.active !== 1) { console.log('[DB] User inactive:', username, user.active); return { success: false, error: 'ACCESS_DENIED' }; }

        const argon2 = await import('argon2');
        try {
            if (await argon2.verify(user.password, passwordTry)) {
                return {
                    success: true,
                    user: {
                        id: user.id,
                        username: user.username,
                        role: user.role,
                        name: user.name,
                        password_reset_required: user.password_reset_required
                    }
                };
            }
        } catch (e) {
            console.error('Password verify failed', e);
        }
        return { success: false, error: 'INVALID_CREDENTIALS' };
    }

    /** A password the person chose for themselves: nothing more to reset. */
    async setOwnPassword(userId: number, password: string) {
        const argon2 = await import('argon2');
        this.db.prepare('UPDATE users SET password = ?, password_reset_required = 0 WHERE id = ?')
            .run(await argon2.hash(password), Number(userId));
    }

    /** A password someone else set, to be replaced at the next sign-in. */
    async setTemporaryPassword(userId: number, password: string) {
        const argon2 = await import('argon2');
        this.db.prepare('UPDATE users SET password = ?, password_reset_required = 1 WHERE id = ?')
            .run(await argon2.hash(password), Number(userId));
    }

    async saveUser(user: any, actingUserId?: number) {
        const argon2 = await import('argon2');

        // Prepare optional fields to ensure they aren't undefined
        const safeUser = {
            specialty: null, license_number: null, abdm_hpr_id: null,
            mobile: null, email: null, designation: null, joining_date: null,
            address: null, emergency_contact_name: null, emergency_contact_phone: null,
            password_reset_required: 0,
            active: 1,
            ...user
        };

        const result = user.id
            ? await this.updateExistingUser(safeUser, user, actingUserId)
            : await this.insertNewUser(safeUser, argon2, actingUserId);

        return result;
    }

    private async updateExistingUser(safeUser: any, user: any, actingUserId?: number) {
        const existing = this.db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
        if (!existing) throw new Error('User not found');
        if (Object.prototype.hasOwnProperty.call(user, 'password')) {
            throw new Error('GENERIC_PASSWORD_CHANGE_FORBIDDEN');
        }
        // Password-reset flags move only through dedicated reset workflows,
        // never through generic profile edits.
        delete safeUser.password_reset_required;
        // Registry IDs live outside most edit forms: an absent value must not
        // wipe the stored one. Clearing goes through an explicit empty string.
        if (user.abdm_hpr_id == null && existing.abdm_hpr_id) {
            safeUser.abdm_hpr_id = existing.abdm_hpr_id;
        }

        const query = this.buildUpdateQuery();
        // Bind exactly the columns the query names: extra keys (username,
        // uuid, reset flags) must never reach the statement.
        const params = {
            id: safeUser.id,
            role: safeUser.role,
            name: safeUser.name,
            active: safeUser.active,
            specialty: safeUser.specialty,
            license_number: safeUser.license_number,
            abdm_hpr_id: safeUser.abdm_hpr_id,
            mobile: safeUser.mobile,
            email: safeUser.email,
            designation: safeUser.designation,
            joining_date: safeUser.joining_date,
            address: safeUser.address,
            emergency_contact_name: safeUser.emergency_contact_name,
            emergency_contact_phone: safeUser.emergency_contact_phone
        };
        const demoted = assertAdminDemotionAllowed(this.db, existing, safeUser.role, actingUserId);
        // The edit form's "Disable User" is a deactivation like any other.
        if (Number(existing.active) === 1 && Number(safeUser.active) !== 1) {
            assertAccountRemovalAllowed(this.db, existing, actingUserId, 'deactivate');
        }
        const result = this.db.prepare(query).run(params);
        if (demoted) this.db.prepare('UPDATE users SET org_admin = 0 WHERE id = ?').run(Number(user.id));
        const role = String(safeUser.role ?? '').trim().toLowerCase();
        if (role === 'admin') {
            // Admin is organisation-wide: making someone admin makes them an
            // organisation admin, at every facility.
            this.db.prepare('UPDATE users SET org_admin = 1 WHERE id = ?').run(Number(user.id));
        } else if (role) {
            // With several facilities, the edited role is the one held at this facility.
            this.db.prepare(`INSERT INTO user_facility_roles (user_id, facility_id, role, granted_by) VALUES (?, ?, ?, ?)
                ON CONFLICT(user_id, facility_id) DO UPDATE SET role = excluded.role`)
                .run(Number(user.id), this.facilityId(), role, actingUserId ?? null);
        }

        if (actingUserId) {
            this.logAudit('USER_UPDATE', 'users', user.id, actingUserId, `Updated user ${user.username}`);
        }
        return result;
    }

    private buildUpdateQuery(): string {
        const baseCols = `role = @role, name = @name, active = @active, specialty = @specialty, license_number = @license_number,
            abdm_hpr_id = @abdm_hpr_id,
            mobile = @mobile, email = @email, designation = @designation, joining_date = @joining_date,
            address = @address, emergency_contact_name = @emergency_contact_name, emergency_contact_phone = @emergency_contact_phone`;

        return `UPDATE users SET ${baseCols} WHERE id = @id`;
    }

    private async insertNewUser(safeUser: any, argon2: any, actingUserId?: number) {
        if (!safeUser.password) throw new Error('Password required for new user');
        if (String(safeUser.role || '').toLowerCase() === 'doctor' && !String(safeUser.license_number || '').trim()) {
            throw new Error('A license number is required for new doctor accounts.');
        }

        console.log(`[DB] Creating user ${safeUser.username}`);
        safeUser.password = await argon2.hash(safeUser.password);
        if (safeUser.role) safeUser.role = safeUser.role.toLowerCase();

        // New users always require password reset if created by Admin
        safeUser.password_reset_required = 1;

        const result = this.db.prepare(`
            INSERT INTO users(
                username, password, role, name, active, specialty, license_number, abdm_hpr_id,
                mobile, email, designation, joining_date, address, emergency_contact_name, emergency_contact_phone,
                password_reset_required
            )
            VALUES(
                @username, @password, @role, @name, @active, @specialty, @license_number, @abdm_hpr_id,
                @mobile, @email, @designation, @joining_date, @address, @emergency_contact_name, @emergency_contact_phone,
                @password_reset_required
            )
        `).run(safeUser);
        if (safeUser.role === 'admin') {
            // Admin is organisation-wide (see updateExistingUser).
            this.db.prepare('UPDATE users SET org_admin = 1 WHERE id = ?').run(Number(result.lastInsertRowid));
        } else {
            grantNewUserRole(this.db, Number(result.lastInsertRowid), safeUser.role, this.facilityId(), actingUserId);
        }

        if (actingUserId) {
            this.logAudit('USER_CREATE', 'users', result.lastInsertRowid, actingUserId, `Created user ${safeUser.username}`);
        }
        return result;
    }

    deleteUser(id: number, actingUserId?: number) {
        // Deactivation, not erasure: staff rows anchor authorship across
        // visits, payments, merges, and audit history. Hard purge is a
        // separate, dependency-checked retention operation (purgeUser).
        const user = this.db.prepare('SELECT id, username, active, org_admin FROM users WHERE id = ?').get(id);
        if (user) assertAccountRemovalAllowed(this.db, user, actingUserId, 'deactivate');
        const result = this.db.prepare('UPDATE users SET active = 0 WHERE id = ?').run(id);
        if (actingUserId) {
            this.logAudit('USER_DEACTIVATE', 'users', id, actingUserId, `Deactivated user ${id}`);
        }
        return result;
    }

    /**
     * Hard purge for retention: allowed only when nothing attributes to
     * the user across visits, billing, triage, overrides, and merges.
     * Audit rows are never a blocker and never deleted — history outlives
     * accounts by design (and FKs are not enforced at runtime, so this
     * sweep is the orphan guard, not the schema).
     */
    purgeUser(id: number, actingUserId?: number) {
        const user = this.db.prepare('SELECT id, username, active, org_admin FROM users WHERE id = ?').get(id) as any;
        if (!user) throw new Error('User not found.');
        assertAccountRemovalAllowed(this.db, user, actingUserId, 'purge');
        const dependencies: string[] = [];
        const attributions: [string, string, string][] = [
            ['visits', 'doctor_id', 'visit(s)'],
            ['visits', 'author_id', 'authored visit(s)'],
            ['invoices', 'created_by', 'invoice(s)'],
            ['payments', 'received_by', 'payment(s)'],
            ['patient_merges', 'merged_by', 'merge(s)'],
            ['vitals', 'performer_id', 'vital(s)'],
            ['patient_allergies', 'recorder_id', 'allergie(s)'],
            ['patient_conditions', 'recorder_id', 'condition(s)'],
            ['patient_medications', 'recorder_id', 'medication(s)'],
            ['patient_queue', 'triage_assessor_id', 'triage assessment(s)'],
            ['queue_triage_history', 'changed_by', 'triage change(s)'],
            ['encounter_requests', 'actor_id', 'encounter request(s)'],
            ['user_permission_overrides', 'granted_by', 'granted override(s)']
        ];
        for (const [table, column, label] of attributions) {
            let count = 0;
            try {
                count = Number((this.db.prepare(
                    `SELECT COUNT(*) as count FROM ${table} WHERE ${column} = ?`).get(id) as any)?.count || 0);
            } catch { continue; }
            if (count > 0) dependencies.push(`${count} ${label}`);
        }
        const owned = this.db.prepare(`SELECT COUNT(*) as count FROM user_permission_overrides
            WHERE user_id = ?`).get(id) as any;
        if (Number(owned?.count) > 0) dependencies.push(`${owned.count} personal override(s)`);
        if (dependencies.length > 0) {
            throw new Error(`Cannot purge: still attributed to ${dependencies.join(', ')}. Deactivate instead.`);
        }
        const result = this.db.prepare('DELETE FROM users WHERE id = ?').run(id);
        this.logAudit('USER_PURGE', 'users', id, actingUserId, `Purged user ${id} after dependency check`);
        return result;
    }

    // ... existing methods ...
    /**
     * One settings view over the organisation row (`settings`) and a
     * facility's own columns (#195), keyed by the legacy settings names so
     * callers are unchanged. Undefined until the organisation row exists.
     */
    private settingsView(columns: string[], facilityId: number = currentFacilityId()) {
        const select = columns.map(column => FACILITY_SETTING_COLUMNS[column]
            ? `f.${FACILITY_SETTING_COLUMNS[column]} AS ${column}`
            : `s.${column}`).join(', ');
        return this.db.prepare(`SELECT ${select} FROM settings s
            LEFT JOIN facilities f ON f.id = ? LIMIT 1`).get(Number(facilityId) || DEFAULT_FACILITY_ID);
    }

    getSettings(facilityId: number = currentFacilityId()) {
        // Explicit column list: keychain-protected blobs (the HIU private
        // key) never ride along on generic settings reads.
        return this.settingsView(SETTINGS_COLUMNS, facilityId);
    }

    /**
     * Desk-safe settings view: identity and feature flags only. Tokens,
     * secrets, file paths, and keys never leave this allowlist, so it is
     * safe to serve to any authenticated role.
     */
    getSanitizedSettings(facilityId: number = currentFacilityId()) {
        return this.settingsView(['clinic_name', 'doctor_name', 'logo_path', 'cloud_enabled',
            'abdm_mock', 'abdm_hip_id', 'abdm_counter_id',
            'abdm_hfr_id', 'abdm_hip_endpoint', 'abdm_hiu_public_key', 'standards_mode',
            'organisation_name'], facilityId);
    }

    // Main-process-only accessor for the keychain-protected HIU private key.
    // Never in generic reads, IPC getters or LAN responses.
    getHiuPrivateProtected(): string | null {
        try {
            const row = this.db.prepare(
                'SELECT abdm_hiu_private_protected AS value FROM settings LIMIT 1').get() as any;
            return row?.value ?? null;
        } catch {
            return null;
        }
    }

    // ... (existing code)

    /** The facility's NalamBook page and opening hours; defaults until saved. */
    getBookingProfile(facilityId: number = currentFacilityId()): BookingProfile {
        const row = this.db.prepare('SELECT booking_profile, name FROM facilities WHERE id = ?')
            .get(Number(facilityId) || DEFAULT_FACILITY_ID) as any;
        let saved: unknown = null;
        try { saved = row?.booking_profile ? JSON.parse(row.booking_profile) : null; } catch { saved = null; }
        const profile = cleanProfile(saved);
        // Only the name is offered: nothing else goes public without being typed.
        return saved ? profile : { ...profile, name: row?.name ?? '' };
    }

    saveBookingProfile(profile: BookingProfile, facilityId: number = currentFacilityId()): void {
        const result = this.db.prepare('UPDATE facilities SET booking_profile = ? WHERE id = ?')
            .run(JSON.stringify(cleanProfile(profile)), Number(facilityId) || DEFAULT_FACILITY_ID);
        if (Number(result?.changes ?? 1) === 0) throw new Error('Unknown facility.');
    }

    getPublicSettings(facilityId: number = currentFacilityId()) {
        return this.settingsView(['clinic_name', 'doctor_name', 'logo_path', 'cloud_enabled', 'standards_mode'], facilityId);
    }

    // RBAC
    getPermissions(role: string): string[] {
        const result = this.db.prepare('SELECT permissions FROM roles WHERE name = ?').get(role);
        if (result && result.permissions) {
            try { return JSON.parse(result.permissions); } catch (e) { return []; }
        }
        return [];
    }

    getAllRoles() {
        return this.db.prepare('SELECT * FROM roles').all().map((r: any) => {
            try {
                return {
                    name: r.name,
                    permissions: JSON.parse(r.permissions)
                };
            } catch (e) {
                console.warn(`[DB] Failed to parse permissions for role ${r.name}`, e);
                return { name: r.name, permissions: [] };
            }
        });
    }

    saveRole(name: string, permissions: string[], actingUserId?: number) {
        const clean = String(name || '').trim().toLowerCase();
        if (!clean) throw new Error('Role name is required.');
        if (!/^[a-z0-9][a-z0-9-_]{1,39}$/.test(clean)) {
            throw new Error('Role name must be 2-40 chars: letters, numbers, hyphen, underscore.');
        }
        const list = Array.isArray(permissions) ? permissions : [];
        const json = JSON.stringify([...new Set(list.map((m) => String(m)))]);
        const result = this.db.prepare('INSERT INTO roles (name, permissions) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET permissions = excluded.permissions').run(clean, json);
        this.logAudit('SAVE', 'roles', 0, actingUserId, `Saved custom role ${clean} (${list.length} permissions)`);
        return result;
    }

    /**
     * Deletes a custom role. Built-in roles and roles still assigned to
     * users are protected: removing either would silently revoke access.
     */
    deleteRole(name: string, actingUserId?: number) {
        const clean = String(name || '').trim().toLowerCase();
        if (['admin', 'doctor', 'nurse', 'receptionist'].includes(clean)) {
            throw new Error('Built-in roles cannot be deleted.');
        }
        const assigned = this.db.prepare(
            'SELECT COUNT(*) as count FROM users WHERE LOWER(role) = ?').get(clean) as any;
        if (assigned && Number(assigned.count) > 0) {
            throw new Error(`Role is still assigned to ${assigned.count} user(s). Reassign them first.`);
        }
        const result = this.db.prepare('DELETE FROM roles WHERE name = ?').run(clean);
        this.logAudit('DELETE', 'roles', 0, actingUserId, `Deleted custom role ${clean}`);
        return result;
    }

    // ------------------------------------------------------------------
    // Demo seed data (first-run onboarding). Admin-only surface.
    // ------------------------------------------------------------------
    private static readonly DEMO_SEED_META_KEY = 'demo_seed_snapshot';

    getDemoSeedState() {
        try {
            const row = this.db.prepare('SELECT value FROM app_meta WHERE key = ?')
                .get(DatabaseService.DEMO_SEED_META_KEY) as any;
            if (!row?.value) return { seeded: false as boolean, seededAt: null as string | null, patientIds: [] as number[] };
            const snapshot = JSON.parse(row.value);
            return {
                seeded: true as boolean,
                seededAt: (snapshot.seededAt as string | null) ?? null,
                patientIds: (snapshot.patientIds as number[]) ?? []
            };
        } catch {
            return { seeded: false as boolean, seededAt: null as string | null, patientIds: [] as number[] };
        }
    }

    /**
     * Loads the made-up demo clinic (demoClinic.ts) so first-run users see
     * live pages instead of empty tables. Refuses when already seeded or when
     * real patients exist, so demo rows can never mingle with clinic data.
     */
    seedDemoData(actingUserId?: number) {
        if (this.getDemoSeedState().seeded) throw new Error('Demo data is already loaded.');
        const existing = this.db.prepare('SELECT COUNT(*) as count FROM patients').get() as any;
        if (existing && Number(existing.count) > 0) {
            throw new Error('Clinic already has patients. Remove demo data first or start from an empty clinic.');
        }
        const actorId = Number(actingUserId);
        if (!Number.isInteger(actorId) || actorId <= 0) throw new Error('A signed-in user is required to load demo data.');
        let count = 0;
        const seed = this.db.transaction(() => {
            const snapshot = seedDemoClinic({
                db: this.db,
                facilityId: this.facilityId(),
                actorId,
                savePatient: (patient) => this.savePatient(patient),
                addToQueue: (patientId, options, actor) => this.addToQueue(patientId, options, actor)
            });
            count = snapshot.patientIds.length;
            this.db.prepare(`INSERT INTO app_meta (key, value, updated_at)
                VALUES (?, ?, CURRENT_TIMESTAMP)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`)
                .run(DatabaseService.DEMO_SEED_META_KEY,
                    JSON.stringify({ seededAt: new Date().toISOString(), ...snapshot }));
        });
        seed();
        this.logAudit('SEED', 'patients', 0, actingUserId, `Loaded demo clinic (${count} made-up patients)`);
        return this.getDemoSeedState();
    }

    private static readonly CLOUD_BACKUP_META_KEY = 'cloud_backup';

    /** Cloud backup's saved state (CloudBackupService), or null when off or the vault is closed. */
    getCloudBackupState(): string | null {
        if (!this.db) return null;
        const row = this.db.prepare('SELECT value FROM app_meta WHERE key = ?')
            .get(DatabaseService.CLOUD_BACKUP_META_KEY) as { value?: string } | undefined;
        return row?.value ?? null;
    }

    saveCloudBackupState(value: string | null): void {
        if (value === null) {
            this.db.prepare('DELETE FROM app_meta WHERE key = ?').run(DatabaseService.CLOUD_BACKUP_META_KEY);
            return;
        }
        this.db.prepare(`INSERT INTO app_meta (key, value, updated_at)
            VALUES (?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`)
            .run(DatabaseService.CLOUD_BACKUP_META_KEY, value);
    }

    private static readonly PUBLIC_DEMO_META_KEY = 'public_demo';

    /**
     * Fills an empty vault as the public demo clinic (NALAMDESK_DEMO): one
     * doctor account every visitor shares, the made-up demo clinic, and a
     * marker without which the server refuses to sign anyone in unasked.
     */
    async seedPublicDemo(doctor: { username: string; password: string }) {
        this.saveSettings({ clinic_name: 'NalamDesk Demo Clinic', doctor_name: 'Dr. Priya Raman' });
        await this.saveUser({
            username: doctor.username, password: doctor.password, role: 'doctor', name: 'Dr. Priya Raman',
            specialty: 'General Medicine', license_number: 'DEMO-0000'
        });
        const doctorId = Number((this.getUserByUsername(doctor.username) as any).id);
        this.seedDemoData(doctorId);
        this.db.prepare('INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)')
            .run(DatabaseService.PUBLIC_DEMO_META_KEY, '1');
    }

    isPublicDemo(): boolean {
        return !!this.db.prepare('SELECT value FROM app_meta WHERE key = ?').get(DatabaseService.PUBLIC_DEMO_META_KEY);
    }

    /**
     * Removes the demo patients with everything recorded for them, and the
     * demo stock. Refuses when never seeded.
     */
    clearDemoData(actingUserId?: number) {
        const state = this.getDemoSeedState();
        if (!state.seeded) throw new Error('No demo data to remove.');
        let snapshot: Partial<DemoClinicSnapshot>;
        try {
            snapshot = JSON.parse((this.db.prepare('SELECT value FROM app_meta WHERE key = ?')
                .get(DatabaseService.DEMO_SEED_META_KEY) as any)?.value || '{}');
        } catch {
            snapshot = {};
        }
        const clear = this.db.transaction(() => {
            clearDemoClinic(this.db, this.facilityId(), snapshot);
            this.db.prepare('DELETE FROM app_meta WHERE key = ?').run(DatabaseService.DEMO_SEED_META_KEY);
        });
        clear();
        this.logAudit('UNSEED', 'patients', 0, actingUserId, 'Removed demo clinic data');
        return this.getDemoSeedState();
    }

    /**
     * Per-user permission deltas over the role baseline (M3-RBAC). One row
     * allows or forbids a single action for a single user; reason is
     * mandatory so the audit trail records why access changed hands.
     */
    getUserOverrides(userId: number) {
        return this.db.prepare(`SELECT * FROM user_permission_overrides
            WHERE user_id = ? ORDER BY action ASC`).all(Number(userId));
    }

    /** All override rows, for compiling the policy set. */
    getAllOverrides() {
        return this.db.prepare(`SELECT user_id, action, effect FROM user_permission_overrides
            ORDER BY user_id ASC, action ASC`).all();
    }

    setUserOverride(input: {
        userId: number; action: string; effect: string; reason: string;
    }, actingUserId?: number) {
        const userId = Number(input?.userId);
        if (!Number.isInteger(userId) || userId <= 0) throw new Error('user_id is required.');
        const action = String(input?.action || '').trim();
        if (!action) throw new Error('action is required.');
        const effect = String(input?.effect || '').trim().toLowerCase();
        if (effect !== 'allow' && effect !== 'forbid') {
            throw new Error(`Unknown override effect: ${input?.effect}`);
        }
        const reason = String(input?.reason || '').trim();
        if (!reason) throw new Error('A reason is required for permission overrides.');
        const user = this.db.prepare('SELECT id FROM users WHERE id = ?').get(userId) as any;
        if (!user) throw new Error('User not found.');
        this.db.prepare(`
            INSERT INTO user_permission_overrides (user_id, action, effect, reason, granted_by)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(user_id, action) DO UPDATE SET
                effect = excluded.effect, reason = excluded.reason,
                granted_by = excluded.granted_by, created_at = CURRENT_TIMESTAMP
        `).run(userId, action, effect, reason, actingUserId ?? null);
        // lastInsertRowid is stale on the CONFLICT/DO UPDATE path, so resolve
        // the row first and audit its actual id.
        const row = this.db.prepare(`SELECT * FROM user_permission_overrides
            WHERE user_id = ? AND action = ?`).get(userId, action) as any;
        this.logAudit('UPSERT', 'user_permission_overrides', Number(row?.id),
            actingUserId, `${effect} ${action} for user ${userId}: ${reason}`);
        return row;
    }

    /**
     * IPC-name alias for the LAN generic dispatcher, which resolves handlers
     * by command name. Electron's explicit handler calls setUserOverride
     * directly; the alias keeps both transports on one implementation.
     */
    saveUserOverride(input: {
        userId: number; action: string; effect: string; reason: string;
    }, actingUserId?: number) {
        return this.setUserOverride(input, actingUserId);
    }

    deleteUserOverride(userId: number, action: string, actingUserId?: number) {
        const cleanAction = String(action || '').trim();
        // Resolve the row id first: auditing users.id would point at the
        // wrong record (same class of bug as the upsert path above).
        const existing = this.db.prepare(`SELECT id FROM user_permission_overrides
            WHERE user_id = ? AND action = ?`).get(Number(userId), cleanAction) as any;
        const result = this.db.prepare(`DELETE FROM user_permission_overrides
            WHERE user_id = ? AND action = ?`).run(Number(userId), cleanAction);
        if (existing?.id) {
            this.logAudit('DELETE', 'user_permission_overrides', Number(existing.id),
                actingUserId, `Removed ${cleanAction} override for user ${userId}`);
        }
        return result;
    }

    saveSettings(settings: any, facilityId: number = currentFacilityId()) {
        // Filter incoming settings to only allowed columns
        const validKeys = Object.keys(settings).filter(k => SETTINGS_COLUMNS.includes(k));

        if (validKeys.length === 0) return; // Nothing to update/insert

        // Practice profile is a closed vocabulary: unknown modes would
        // silently fork display behavior across clients.
        if (validKeys.includes('standards_mode')
            && settings.standards_mode !== 'india_abdm' && settings.standards_mode !== 'international') {
            throw new Error('Unknown standards mode.');
        }

        // Organisation keys go to the settings row; clinic identity,
        // letterhead and ABDM HIP keys go to the facility (#195).
        const orgKeys = validKeys.filter(k => !FACILITY_SETTING_COLUMNS[k]);
        const facilityKeys = validKeys.filter(k => FACILITY_SETTING_COLUMNS[k]);
        const save = this.db.transaction(() => {
            this.ensureSettingsRow();
            if (orgKeys.length > 0) {
                const params: any = {};
                orgKeys.forEach(k => params[k] = settings[k]);
                this.db.prepare(`UPDATE settings SET ${orgKeys.map(k => `${k} = @${k}`).join(', ')}`).run(params);
            }
            if (facilityKeys.length > 0) {
                const params: any = { facility_id: Number(facilityId) || DEFAULT_FACILITY_ID };
                facilityKeys.forEach(k => params[k] = k === 'clinic_name' ? (settings[k] ?? '') : settings[k]);
                const result = this.db.prepare(`UPDATE facilities SET ${facilityKeys
                    .map(k => `${FACILITY_SETTING_COLUMNS[k]} = @${k}`).join(', ')} WHERE id = @facility_id`).run(params);
                if (Number(result?.changes ?? 1) === 0) throw new Error('Unknown facility.');
            }
        });
        return (save as any).immediate ? (save as any).immediate() : (save as any)();
    }

    /** The organisation row is a singleton created on first save. */
    private ensureSettingsRow() {
        const row = this.db.prepare('SELECT COUNT(*) AS n FROM settings').get() as any;
        // abdm_mock is written NULL explicitly: its column default (1, from v13)
        // would otherwise pin a new install to the mock gateway after pairing (#264).
        if (!Number(row?.n)) this.db.prepare('INSERT INTO settings (abdm_mock) VALUES (NULL)').run();
    }

    // Dedicated writer for the keychain-protected HIU private key: plaintext
    // key material never crosses generic settings paths.
    saveHiuPrivateProtected(protectedValue: string) {
        const existing = this.getSettings();
        if (existing) {
            this.db.prepare('UPDATE settings SET abdm_hiu_private_protected = ?').run(protectedValue);
        } else {
            this.db.prepare('INSERT INTO settings(abdm_hiu_private_protected, abdm_mock) VALUES(?, NULL)').run(protectedValue);
        }
    }

    /**
     * Writes both HIU keypair halves atomically: a crash between the two
     * writes must never leave a public key paired with another key's
     * private half (records encrypted to it would be undecryptable).
     */
    saveHiuKeypair(publicKey: string, protectedPrivate: string) {
        const save = this.db.transaction(() => {
            const existing = this.getSettings();
            if (existing) {
                this.db.prepare(`UPDATE settings
                    SET abdm_hiu_private_protected = ?, abdm_hiu_public_key = ?`).run(protectedPrivate, publicKey);
            } else {
                this.db.prepare(`INSERT INTO settings(abdm_hiu_private_protected, abdm_hiu_public_key, abdm_mock)
                    VALUES(?, ?, NULL)`).run(protectedPrivate, publicKey);
            }
        });
        return (save as any).immediate ? (save as any).immediate() : (save as any)();
    }

    // Main-process-only: this computer's NalamDesk Cloud identity (#154),
    // one per facility (#215). The private keys in it are keychain-wrapped;
    // never exposed over IPC or LAN.
    getCloudDevice(facilityId: number = currentFacilityId()): CloudDeviceRow | null {
        try {
            const row = this.db.prepare('SELECT * FROM cloud_device WHERE facility_id = ?').get(Number(facilityId)) as any;
            if (!row) return null;
            delete row.facility_id;
            return row as CloudDeviceRow;
        } catch {
            return null;
        }
    }

    saveCloudDevice(row: CloudDeviceRow, facilityId: number = currentFacilityId()) {
        const columns = [
            'state', 'hfr_id', 'request_id', 'request_expires_at', 'device_id', 'clinic_id', 'data_push_url', 'label',
            'signing_public', 'signing_private_protected', 'signing_created_at', 'previous_signing_public',
            'previous_signing_private_protected', 'sealing_public', 'sealing_private_protected', 'paired_at',
            'revoked_reason', 'updated_at', 'iot_private_protected', 'iot_public', 'iot_certificate_pem', 'iot_endpoint',
            'iot_topic', 'iot_client_id'
        ] as const;
        const params: Record<string, unknown> = { facility_id: Number(facilityId) };
        for (const column of columns) params[column] = row[column] ?? null;
        const placeholders = columns.map((c) => `@${c}`).join(', ');
        const save = this.db.transaction(() => {
            if (!this.db.prepare('SELECT 1 AS ok FROM facilities WHERE id = ?').get(Number(facilityId))) {
                throw new Error('Unknown facility.');
            }
            // One live pairing per HFR ID: the relay keeps one computer per HFR ID.
            // Another facility's expired request is dropped rather than blocking it.
            if (row.state !== 'revoked') {
                this.db.prepare(`DELETE FROM cloud_device WHERE hfr_id = ? AND facility_id <> ? AND state = 'requested'
                    AND COALESCE(request_expires_at, 0) <= ?`).run(row.hfr_id, Number(facilityId), Date.now());
                const holder = this.db.prepare(`SELECT f.name, f.code, d.state FROM cloud_device d
                    LEFT JOIN facilities f ON f.id = d.facility_id
                    WHERE d.hfr_id = ? AND d.facility_id <> ? AND d.state <> 'revoked'`).get(row.hfr_id, Number(facilityId)) as any;
                if (holder) {
                    const where = holder.name || holder.code || 'Another facility';
                    const what = holder.state === 'requested' ? 'has a pairing request open for' : 'is already paired with';
                    throw new Error(`${where} ${what} this HFR ID. Cancel or unpair it there first.`);
                }
            }
            this.db.prepare(`INSERT OR REPLACE INTO cloud_device(facility_id, ${columns.join(', ')})
                VALUES(@facility_id, ${placeholders})`).run(params);
        });
        return (save as any).immediate ? (save as any).immediate() : (save as any)();
    }

    clearCloudDevice(facilityId: number = currentFacilityId()) {
        this.db.prepare('DELETE FROM cloud_device WHERE facility_id = ?').run(Number(facilityId));
    }

    // The clinic computer of a clinic with sealed records. Who may change it is
    // checked by the sealed staff session: no server or desktop offers these.
    getSealedConnector(): { device: string; label: string } | null {
        const row = this.db.prepare('SELECT device_id, label FROM sealed_connector WHERE id = 1').get() as any;
        return row ? { device: String(row.device_id), label: String(row.label) } : null;
    }

    saveSealedConnector(device: string, label: string, actingUserId: number) {
        this.db.prepare('INSERT OR REPLACE INTO sealed_connector(id, device_id, label, chosen_by) VALUES(1, ?, ?, ?)')
            .run(device, label, actingUserId);
    }

    clearSealedConnector() {
        this.db.prepare('DELETE FROM sealed_connector').run();
    }

    /**
     * Saves a sealed device made without internet that did not fit when they
     * came to be joined, and nobody has dealt with yet. The table exists only
     * in a clinic whose devices save apart.
     */
    getSealedReview(): Array<{ id: number; saved_at: string; device: string; user_id: number | null; method: string | null; details: string | null; table_name: string; reason: string }> {
        if (!this.db.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'sealed_review'`).get()) return [];
        return this.db.prepare(`SELECT id, saved_at, device, user_id, method, details, table_name, reason
            FROM sealed_review WHERE done_by IS NULL ORDER BY id`).all() as any[];
    }

    closeSealedReview(id: number, actingUserId: number) {
        const closed = this.db.prepare('UPDATE sealed_review SET done_by = ? WHERE id = ? AND done_by IS NULL').run(actingUserId, id);
        if (closed.changes) this.logAudit('UPDATE', 'sealed_review', id, actingUserId, 'Marked a save that did not fit as dealt with');
    }

    /** What staff call the devices of a clinic with sealed records, by device id. */
    getSealedDeviceNames(): Record<string, string> {
        const rows = this.db.prepare('SELECT device_id, label FROM sealed_device_name').all() as any[];
        return Object.fromEntries(rows.map((row) => [String(row.device_id), String(row.label)]));
    }

    saveSealedDeviceName(device: string, label: string, actingUserId: number) {
        this.db.prepare('INSERT OR REPLACE INTO sealed_device_name(device_id, label, named_by) VALUES(?, ?, ?)')
            .run(device, label, actingUserId);
    }

    /** Facilities with a cloud identity: the ones whose cloud work starts at launch. */
    listCloudDeviceFacilities(): number[] {
        try {
            return (this.db.prepare('SELECT facility_id FROM cloud_device ORDER BY facility_id').all() as any[])
                .map((row) => Number(row.facility_id));
        } catch {
            return [];
        }
    }

    /** Active facilities, for the per-facility pairing list on the admin screen. */
    listFacilitiesForCloud(): Array<{ id: number; code: string; name: string }> {
        return this.db.prepare('SELECT id, code, name FROM facilities WHERE active = 1 ORDER BY id').all() as any[];
    }

    // ABDM callbacks and data pushes opened from the cloud mailbox (#155).
    // Each item belongs to the facility whose mailbox it came from (#215).
    saveAbdmInboxItem(row: AbdmInboxRow) {
        this.db.prepare(`INSERT OR IGNORE INTO abdm_mailbox(id, type, path, request_id, received_at, payload, created_at, facility_id)
            VALUES(@id, @type, @path, @request_id, @received_at, @payload, @created_at, @facility_id)`)
            .run({ ...row, created_at: Date.now(), facility_id: this.facilityId() });
    }

    hasAbdmMailboxItem(id: string): boolean {
        return !!this.db.prepare('SELECT 1 FROM abdm_mailbox WHERE id = ?').get(id);
    }

    /** New items from every facility's mailbox; the processor applies each as its facility. */
    getNewAbdmMailboxItems(limit: number) {
        return this.db.prepare(`SELECT id, type, path, request_id, received_at, payload, status, facility_id FROM abdm_mailbox
            WHERE status = 'new' ORDER BY created_at ASC, id ASC LIMIT ?`).all(limit);
    }

    setAbdmMailboxStatus(id: string, status: 'processed' | 'failed') {
        // A handled data push goes: it is a second copy of the record, which
        // this computer's key opens, and it would outlive the record's expiry.
        this.db.prepare(`UPDATE abdm_mailbox SET status = ?,
            payload = CASE WHEN type = 'abdm-data-push' THEN '' ELSE payload END WHERE id = ?`).run(status, id);
    }

    abdmMailboxRequestSeen(path: string, requestId: string, exceptId: string): boolean {
        return !!this.db.prepare(`SELECT 1 FROM abdm_mailbox
            WHERE request_id = ? AND path = ? AND id != ? AND status = 'processed' AND facility_id = ? LIMIT 1`)
            .get(requestId, path, exceptId, this.facilityId());
    }

    getDashboardStats() {        const totalPatients = this.db.prepare('SELECT count(*) as count FROM patients WHERE merged_into IS NULL AND active != 0').get().count;
        // Today's visits, by the clinic-local day (visit dates are stored in UTC).
        const todayVisits = this.db.prepare("SELECT count(*) as count FROM visits WHERE date(date, 'localtime') = date('now', 'localtime') AND status = 'finished' AND facility_id = ?")
            .get(this.facilityId()).count;
        return { totalPatients, todayVisits };
    }

    // Doctors
    getDoctors() {
        // Doctors are the users holding the doctor role at this facility.
        return this.db.prepare(`SELECT u.* FROM users u
            JOIN user_facility_roles r ON r.user_id = u.id AND r.facility_id = ?
            WHERE r.role = 'doctor' AND u.active = 1`).all(this.facilityId());
    }

    // Patients
    /**
     * Every matching patient, newest first. With a `limit`, one page of them,
     * each row carrying `total_count` so a list can say how many there are.
     */
    getPatients(query: string = '', includeArchived = false, limit?: number) {
        const paged = Number.isInteger(limit) && (limit as number) > 0;
        const columns = paged ? '*, COUNT(*) OVER () AS total_count' : '*';
        const page = paged ? (limit as number) : -1;
        if (!query) {
            return this.db.prepare(`SELECT ${columns} FROM patients WHERE merged_into IS NULL ${includeArchived ? '' : 'AND active != 0'}
                ORDER BY created_at DESC, id DESC LIMIT ?`).all(page);
        }
        const search = `%${query.trim().replace(/[\\%_]/g, '\\$&')}%`;
        // Identifier-aware search (#55): chart columns plus the
        // extensible registry, so an ABHA number or insurance id finds
        // the chart without knowing which system holds it.
        return this.db.prepare(`
        SELECT ${columns} FROM patients
      WHERE (name LIKE ? ESCAPE '\\' OR mobile LIKE ? ESCAPE '\\' OR mrn LIKE ? ESCAPE '\\'
        OR abha_number LIKE ? ESCAPE '\\' OR abha_address LIKE ? ESCAPE '\\'
        OR EXISTS (SELECT 1 FROM patient_identifiers WHERE patient_id = patients.id AND value LIKE ? ESCAPE '\\'))
        AND merged_into IS NULL ${includeArchived ? '' : 'AND active != 0'}
            ORDER BY created_at DESC, id DESC LIMIT ?
                `).all(search, search, search, search, search, search, page);
    }

    /**
     * Patient INSERT with the UNIQUE index as the final arbiter: the
     * read-then-insert MRN check above narrows accidental reuse, but only
     * the constraint closes the concurrent-registration race. Surfaces a
     * friendly error instead of raw SQLite constraint text.
     */
    private insertPatientRow(patient: any) {
        try {
            return this.db.prepare(`
        INSERT INTO patients(
            uuid, name, mobile, age, gender, address,
            dob, dob_estimated, blood_group, email, emergency_contact_name, emergency_contact_mobile,
            street, city, state, zip_code, insurance_provider, policy_number,
            abha_address, abha_name, abha_number, mrn
        )
        VALUES(
            @uuid, @name, @mobile, @age, @gender, @address,
            @dob, @dob_estimated, @blood_group, @email, @emergency_contact_name, @emergency_contact_mobile,
            @street, @city, @state, @zip_code, @insurance_provider, @policy_number,
            @abha_address, @abha_name, @abha_number, @mrn
        )
            `).run({ ...patient, mrn: patient.mrn ?? null });
        } catch (e: any) {
            // Narrow to the MRN index: any other constraint failure (uuid,
            // future unique columns) must surface unmasked.
            if (/UNIQUE constraint failed: patients\.mrn/.test(String(e?.message || ''))) {
                throw new Error('MRN is already registered.');
            }
            if (/UNIQUE constraint failed: patients\.abha_number/.test(String(e?.message || ''))) {
                throw new Error('ABHA number is already registered.');
            }
            throw e;
        }
    }

    /**
     * Duplicate-warning candidates for registration: exact MRN, exact
     * mobile, and name+DOB matches. Shared phone numbers score lower and
     * are labeled as possible (never identical) — twins and families share
     * numbers. Merged-away charts are excluded from results.
     * Identifier matches (#55) score like MRN: a national id collision
     * almost always means the same person, mistyped or re-registered.
     */
    findDuplicateCandidates(input: {
        name?: string; dob?: string | null; mobile?: string; mrn?: string;
        abhaNumber?: string; identifier?: string; excludeId?: number;
    }) {
        const name = String(input?.name || '').trim();
        const dob = input?.dob ? String(input.dob).slice(0, 10) : '';
        const mobile = String(input?.mobile || '').trim();
        const mrn = String(input?.mrn || '').trim();
        const abhaNumber = String(input?.abhaNumber || '').trim();
        const identifier = String(input?.identifier || '').trim();
        const excludeId = Number(input?.excludeId) || 0;
        if (!name && !mobile && !mrn && !abhaNumber && !identifier) return [];
        // SQL prefilter first: JS scoring runs over the matching subset,
        // never the whole chart table on every keystroke.
        const filters: string[] = [];
        const params: unknown[] = [];
        if (mrn) {
            filters.push('LOWER(mrn) = LOWER(?)');
            params.push(mrn);
        }
        if (abhaNumber) {
            filters.push('abha_number = ?');
            params.push(abhaNumber);
        }
        if (mobile) {
            filters.push('mobile = ?');
            params.push(mobile);
        }
        if (name) {
            filters.push('LOWER(name) = LOWER(?)');
            params.push(name);
        }
        if (identifier) {
            filters.push(`EXISTS (SELECT 1 FROM patient_identifiers
                WHERE patient_id = patients.id AND LOWER(value) = LOWER(?))`);
            params.push(identifier);
        }
        params.push(excludeId);
        const rows = this.db.prepare(`SELECT id, uuid, mrn, name, mobile, age, gender, dob, dob_estimated, abha_number
            FROM patients WHERE (${filters.join(' OR ')}) AND (merged_into IS NULL) AND id != ?`)
            .all(...params) as any[];
        const scored: { patient: any; signals: string[]; score: number }[] = [];
        for (const row of rows) {
            const signals: string[] = [];
            let score = 0;
            if (mrn && row.mrn && String(row.mrn).toLowerCase() === mrn.toLowerCase()) {
                signals.push('mrn');
                score = Math.max(score, 100);
            }
            if (abhaNumber && row.abha_number && String(row.abha_number) === abhaNumber) {
                signals.push('abha-number');
                score = Math.max(score, 100);
            }
            const rowDob = row.dob ? String(row.dob).slice(0, 10) : '';
            if (name && row.name && String(row.name).trim().toLowerCase() === name.toLowerCase()) {
                if (dob && rowDob && rowDob === dob) {
                    signals.push('name-dob');
                    score = Math.max(score, 85);
                } else {
                    signals.push('name');
                    score = Math.max(score, 30);
                }
            }
            if (mobile && row.mobile && String(row.mobile).trim() === mobile) {
                signals.push('phone-shared-possible');
                score = Math.max(score, 60);
            }
            if (signals.length > 0) scored.push({ patient: row, signals, score });
        }
        // Registry hits join by id: they matched SQL but carry their own signal.
        if (identifier) {
            const hits = this.db.prepare(`SELECT patient_id FROM patient_identifiers
                WHERE LOWER(value) = LOWER(?)`).all(identifier) as any[];
            const hitIds = new Set(hits.map((h: any) => Number(h.patient_id)));
            for (const entry of scored) {
                if (hitIds.has(Number(entry.patient.id)) && !entry.signals.includes('identifier')) {
                    entry.signals.push('identifier');
                    entry.score = Math.max(entry.score, 100);
                }
            }
        }
        return scored.sort((a, b) => b.score - a.score).slice(0, 10);
    }

    /**
     * Flexible identifiers (issue #55): every chart can carry MRN,
     * ABHA number/address, insurance, and free-form ids at once.
     * Values are validated per system and unique per (system, value)
     * across all charts — a national id must never point at two charts.
     */
    getIdentifiers(patientId: number) {
        return this.db.prepare(`SELECT id, patient_id, system, type_code, value, is_primary, created_at
            FROM patient_identifiers WHERE patient_id = ? ORDER BY is_primary DESC, system, value`)
            .all(Number(patientId));
    }

    saveIdentifier(patientId: number, input: { system: string; typeCode?: string; value: string; isPrimary?: boolean }, actingUserId?: number) {
        const pid = Number(patientId);
        if (!pid) throw new Error('A chart is required for identifiers.');
        const canonical = validateIdentifier(input?.system, input?.value);
        const clash = this.db.prepare(
            'SELECT patient_id FROM patient_identifiers WHERE system = ? AND value = ?')
            .get(input.system, canonical) as any;
        if (clash && Number(clash.patient_id) !== pid) {
            throw new Error('This identifier is already registered on another chart.');
        }
        const existing = this.db.prepare(
            'SELECT id FROM patient_identifiers WHERE patient_id = ? AND system = ? AND value = ?')
            .get(pid, input.system, canonical) as any;
        if (input?.isPrimary) {
            this.db.prepare('UPDATE patient_identifiers SET is_primary = 0 WHERE patient_id = ?').run(pid);
        }
        if (existing) {
            this.db.prepare(`UPDATE patient_identifiers
                SET type_code = ?, is_primary = ? WHERE id = ?`)
                .run(input?.typeCode ?? null, input?.isPrimary ? 1 : 0, existing.id);
            return { id: existing.id, updated: true };
        }
        const result = this.db.prepare(`INSERT INTO patient_identifiers
            (patient_id, system, type_code, value, is_primary)
            VALUES (?, ?, ?, ?, ?)`)
            .run(pid, input.system, input?.typeCode ?? null, canonical, input?.isPrimary ? 1 : 0);
        if (actingUserId) {
            this.logAudit('IDENTIFIER_ADD', 'patient_identifiers', result.lastInsertRowid as number,
                actingUserId, `Added ${input.system} identifier to chart ${pid}`);
        }
        return { id: result.lastInsertRowid, updated: false };
    }

    deleteIdentifier(id: number, actingUserId?: number) {
        const row = this.db.prepare(
            'SELECT patient_id, system, value FROM patient_identifiers WHERE id = ?').get(Number(id)) as any;
        if (!row) throw new Error('Identifier not found.');
        // The clinic MRN lives on patients.mrn as the fast path: removing
        // its registry row must not orphan the chart's primary pointer.
        if (row.system === 'mrn') {
            throw new Error('The clinic MRN cannot be removed; it is the chart identity.');
        }
        this.db.prepare('DELETE FROM patient_identifiers WHERE id = ?').run(Number(id));
        if (actingUserId) {
            this.logAudit('IDENTIFIER_REMOVE', 'patient_identifiers', Number(id),
                actingUserId, `Removed ${row.system} identifier from chart ${row.patient_id}`);
        }
        return { deleted: true };
    }

    /** Tables whose patient_id rows move on merge (queue history follows queue rows). */
    // patient_queue moves first: visit triggers validate queue-entry
    // ownership, so queue rows must already point at the survivor.
    // Tables that merges once left behind on the absorbed chart; see
    // repairStrandedMergeRows.
    private static readonly LATE_MERGE_TABLES: { table: string; idColumn: string; where?: string }[] = [
        { table: 'prescriptions', idColumn: 'id' },
        { table: 'lab_orders', idColumn: 'id' },
        { table: 'lab_results', idColumn: 'id' },
        { table: 'lab_result_errors', idColumn: 'id' },
        { table: 'invoices', idColumn: 'id' },
        { table: 'follow_ups', idColumn: 'id' },
        { table: 'abdm_hip_links', idColumn: 'care_context_ref' },
        // The clinic MRN is the absorbed chart's own identity and stays on it.
        { table: 'patient_identifiers', idColumn: 'id', where: "system != 'mrn'" }
    ];

    private static readonly MERGE_TABLES: { table: string; idColumn: string; where?: string }[] = [
        { table: 'patient_queue', idColumn: 'id' },
        { table: 'visits', idColumn: 'id' },
        { table: 'vitals', idColumn: 'id' },
        { table: 'appointments', idColumn: 'id' },
        { table: 'encounter_requests', idColumn: 'request_id' },
        { table: 'patient_allergies', idColumn: 'id' },
        { table: 'patient_conditions', idColumn: 'id' },
        { table: 'patient_medications', idColumn: 'id' },
        { table: 'abdm_consents', idColumn: 'id' },
        { table: 'abdm_fetched_records', idColumn: 'id' },
        ...DatabaseService.LATE_MERGE_TABLES
    ];

    private mergeableChart(id: number) {
        const row = this.db.prepare(`SELECT id, name, mrn, mobile, gender, dob, abha_address, abha_name,
            abha_number, merged_into
            FROM patients WHERE id = ?`).get(Number(id)) as any;
        if (!row) throw new Error(`Patient #${id} not found.`);
        if (row.merged_into != null) throw new Error(`${row.name || `Patient #${id}`} is already merged and cannot be merged again.`);
        return row;
    }

    /**
     * Merge preview: both charts, per-table move counts, and hard stops.
     * Refuses nothing itself — mergePatients enforces the same rules.
     */
    previewPatientMerge(input: { survivorId: number; duplicateId: number }) {
        const survivorId = Number(input?.survivorId);
        const duplicateId = Number(input?.duplicateId);
        const survivor = this.mergeableChart(survivorId);
        const duplicate = this.mergeableChart(duplicateId);
        if (Number(survivorId) === Number(duplicateId)) throw new Error('Survivor and duplicate must differ.');
        const counts: Record<string, number> = {};
        for (const { table } of DatabaseService.MERGE_TABLES) {
            try {
                counts[table] = Number((this.db.prepare(
                    `SELECT COUNT(*) as count FROM ${table} WHERE patient_id = ?`).get(duplicate.id) as any)?.count || 0);
            } catch { counts[table] = 0; }
        }
        const warnings: string[] = [];
        for (const pid of [survivor.id, duplicate.id]) {
            const active = this.db.prepare(
                `SELECT id FROM visits WHERE patient_id = ? AND status = 'in-progress' LIMIT 1`).get(pid) as any;
            if (active) warnings.push(`Patient #${pid} has an active encounter: resolve it before merging.`);
        }
        if (duplicate.abha_address && survivor.abha_address
            && String(duplicate.abha_address) !== String(survivor.abha_address)) {
            warnings.push('Both charts hold different health IDs: unlink one before merging.');
        }
        if (duplicate.abha_number && survivor.abha_number) {
            warnings.push('Both charts hold different ABHA numbers: they may be different people.');
        }
        return { survivor, duplicate, counts, warnings };
    }

    /**
     * Merges duplicateId into survivorId: reassigns related rows, moves an
     * uncontested health-ID link, links the absorbed chart, and records
     * every moved row for rollback. Doctor/admin-only at the IPC layer.
     */
    mergePatients(input: { survivorId: number; duplicateId: number; reason: string }, actingUserId?: number) {
        const reason = String(input?.reason || '').trim();
        if (!reason) throw new Error('A reason is required for merging charts.');
        const survivorId = Number(input?.survivorId);
        const duplicateId = Number(input?.duplicateId);
        if (!Number.isInteger(survivorId) || !Number.isInteger(duplicateId)) {
            throw new Error('Survivor and duplicate ids are required.');
        }
        if (survivorId === duplicateId) throw new Error('Survivor and duplicate must differ.');
        const merge = this.db.transaction(() => {
            const survivor = this.mergeableChart(survivorId);
            const duplicate = this.mergeableChart(duplicateId);
            for (const pid of [survivor.id, duplicate.id]) {
                const active = this.db.prepare(
                    `SELECT id FROM visits WHERE patient_id = ? AND status = 'in-progress' LIMIT 1`).get(pid) as any;
                if (active) throw new Error(`Patient #${pid} has an active encounter: resolve it before merging.`);
            }
            if (duplicate.abha_address && survivor.abha_address
                && String(duplicate.abha_address) !== String(survivor.abha_address)) {
                throw new Error('Both charts hold different health IDs: unlink one before merging.');
            }
            // Numbers are unique per chart, so two of them are two different ones.
            if (duplicate.abha_number && survivor.abha_number) {
                throw new Error('Both charts hold different ABHA numbers: they may be different people.');
            }
            const moved = this.moveChartRows(DatabaseService.MERGE_TABLES, duplicate.id, survivor.id);
            const movedNumber = this.moveAbhaNumber(duplicate.id, survivor.id);
            if (movedNumber) moved.push(movedNumber);
            let movedAbhaAddress: string | null = null;
            let movedAbhaName: string | null = null;
            if (duplicate.abha_address && !survivor.abha_address) {
                // Clear first, then set: the unique index forbids two rows
                // holding the same health ID even mid-move.
                this.db.prepare('UPDATE patients SET abha_address = NULL, abha_name = NULL WHERE id = ?')
                    .run(duplicate.id);
                this.db.prepare('UPDATE patients SET abha_address = ?, abha_name = ? WHERE id = ?')
                    .run(duplicate.abha_address, duplicate.abha_name, survivor.id);
                movedAbhaAddress = duplicate.abha_address;
                movedAbhaName = duplicate.abha_name;
                moved.push({ table: 'patients_abha', idColumn: '', rowId: duplicate.id });
            }
            this.db.prepare('UPDATE patients SET merged_into = ? WHERE id = ?').run(survivor.id, duplicate.id);
            const record = this.db.prepare(`INSERT INTO patient_merges
                (survivor_id, duplicate_id, reason, merged_by, moved_abha_address, moved_abha_name)
                VALUES (?, ?, ?, ?, ?, ?)`)
                .run(survivor.id, duplicate.id, reason, actingUserId ?? null, movedAbhaAddress, movedAbhaName) as any;
            const mergeId = Number(record.lastInsertRowid);
            this.recordMergeItems(mergeId, moved);
            return { mergeId, moved: moved.length };
        });
        const result = merge();
        this.logAudit('MERGE', 'patients', duplicateId, actingUserId,
            `Merged patient #${duplicateId} into #${survivorId} (${result.moved} rows): ${reason}`);
        return { ...result, survivorId, duplicateId };
    }

    /**
     * Reverses a merge via its ledger: rows move back, the link clears, the
     * merge is stamped undone (ledger itself is append-only history).
     */
    unmergePatients(duplicateId: number, actingUserId?: number) {
        const dup = Number(duplicateId);
        const undo = this.db.transaction(() => {
            const open = this.db.prepare(`SELECT * FROM patient_merges
                WHERE duplicate_id = ? AND undone_at IS NULL ORDER BY id DESC LIMIT 1`).get(dup) as any;
            if (!open) throw new Error('No open merge found for this chart.');
            const items = this.db.prepare(`SELECT table_name, id_column, row_id FROM patient_merge_items
                WHERE merge_id = ?`).all(open.id) as any[];
            // Table names below come from our own ledger (written from the
            // static MERGE_TABLES allowlist), never from caller input.
            const allowed = new Map(
                DatabaseService.MERGE_TABLES.map((t) => [t.table, t.idColumn] as [string, string]));
            for (const item of items) {
                if (item.table_name === 'patients_abha') {
                    // Restore exactly what moved (ledger values, not the
                    // survivor's current link, which may have changed since).
                    // A survivor link acquired after the merge is theirs now:
                    // only clear what this merge placed.
                    const current = this.db.prepare(
                        'SELECT abha_address FROM patients WHERE id = ?').get(open.survivor_id) as any;
                    if (!current?.abha_address || current.abha_address === open.moved_abha_address) {
                        this.db.prepare('UPDATE patients SET abha_address = NULL, abha_name = NULL WHERE id = ?')
                            .run(open.survivor_id);
                    }
                    this.db.prepare('UPDATE patients SET abha_address = ?, abha_name = ? WHERE id = ?')
                        .run(open.moved_abha_address, open.moved_abha_name, open.duplicate_id);
                    continue;
                }
                if (item.table_name === 'patients_abha_number') {
                    this.db.prepare('UPDATE patients SET abha_number = NULL WHERE id = ? AND abha_number = ?')
                        .run(open.survivor_id, item.row_id);
                    this.db.prepare('UPDATE patients SET abha_number = ? WHERE id = ?')
                        .run(item.row_id, open.duplicate_id);
                    continue;
                }
                const idColumn = allowed.get(item.table_name);
                if (!idColumn || item.id_column !== idColumn) continue;
                this.db.prepare(`UPDATE ${item.table_name} SET patient_id = ? WHERE ${idColumn} = ?`)
                    .run(open.duplicate_id, item.row_id);
            }
            this.db.prepare('UPDATE patients SET merged_into = NULL WHERE id = ?').run(open.duplicate_id);
            this.db.prepare(`UPDATE patient_merges SET undone_at = CURRENT_TIMESTAMP WHERE id = ?`).run(open.id);
            return { open, movedBack: items.length };
        });
        const { open, movedBack } = undo();
        this.logAudit('UNMERGE', 'patients', open.duplicate_id, actingUserId,
            `Unmerged patient #${open.duplicate_id} from #${open.survivor_id} (${movedBack} rows restored)`);
        return { mergeId: open.id, movedBack };
    }

    getPatientById(id: number) {
        return this.db.prepare('SELECT * FROM patients WHERE id = ?').get(id);
    }

    // Links (or unlinks with nulls) a verified ABHA address to a patient.
    // Address shape is validated here so every writer shares one rule.
    linkAbhaAddress(patientId: number, link: { abhaAddress?: string | null; abhaName?: string | null; abhaNumber?: string | null }, actingUserId?: number) {
        const id = Number(patientId);
        if (!Number.isInteger(id) || id <= 0) throw new Error('Valid patient id is required.');
        const address = link?.abhaAddress == null ? null : String(link.abhaAddress).trim();
        // Enrolment can return only the ABHA number, before any address exists.
        const onlyNumber = address !== null && /^\d{2}-?\d{4}-?\d{4}-?\d{4}$/.test(address)
            ? normalizeAbhaNumber(address) : null;
        if (address !== null && !onlyNumber && !/^[\w.-]+@[A-Za-z]{2,}$/.test(address)) {
            throw new Error('Health ID looks invalid. Use the format name@abdm.');
        }
        const name = link?.abhaName == null ? null : String(link.abhaName).trim() || null;
        if (address !== null) {
            const clash = this.db.prepare(
                'SELECT id FROM patients WHERE abha_address IS NOT NULL AND LOWER(abha_address) = LOWER(?) AND id != ? LIMIT 1'
            ).get(address, id) as any;
            if (clash) {
                throw new Error('This health ID is already linked to another patient record.');
            }
        }
        // Shape only: ABDM issued it, so the desk checksum rule must not refuse it.
        const number = normalizeAbhaNumber(link?.abhaNumber) || onlyNumber;
        if (number) {
            const clash = this.db.prepare(
                `SELECT id FROM patients WHERE abha_number = ? AND id != ?
                 UNION SELECT patient_id FROM patient_identifiers WHERE system = 'abha-number' AND value = ? AND patient_id != ? LIMIT 1`
            ).get(number, id, number, id) as any;
            if (clash) {
                throw new Error('This ABHA number is already linked to another patient record.');
            }
        }
        this.db.transaction(() => {
            const before = this.db.prepare('SELECT abha_address, abha_number FROM patients WHERE id = ?').get(id) as any;
            // Unlinking clears both; a link without a number keeps the stored one.
            const nextNumber = address === null ? null : (number ?? before?.abha_number ?? null);
            this.db.prepare('UPDATE patients SET abha_address = ?, abha_name = ?, abha_number = ? WHERE id = ?')
                .run(address, name, nextNumber, id);
            this.syncHealthIds(id, before);
        })();
        this.logAudit('ABHA_LINK', 'patients', id, actingUserId,
            address ? `Linked health ID ${address}` : 'Removed health ID link');
        return this.getPatientById(id);
    }

    /**
     * Keeps the chart's identifier list in step with patients.abha_address and
     * abha_number. `before` is the row as it was; only those values are
     * dropped, so identifiers added by hand stay.
     */
    private syncHealthIds(patientId: number, before?: { abha_address?: string | null; abha_number?: string | null }) {
        const after = this.db.prepare('SELECT abha_address, abha_number FROM patients WHERE id = ?').get(patientId) as any;
        const listed = (row: any) => ({
            // A number standing in for a missing address is not an address.
            'abha-address': String(row?.abha_address || '').includes('@') ? String(row.abha_address).toLowerCase() : null,
            'abha-number': row?.abha_number ? String(row.abha_number) : null
        });
        const was = listed(before);
        const now = listed(after);
        for (const system of ['abha-address', 'abha-number'] as const) {
            if (was[system] && was[system] !== now[system]) {
                this.db.prepare('DELETE FROM patient_identifiers WHERE patient_id = ? AND system = ? AND value = ?')
                    .run(patientId, system, was[system]);
            }
            if (now[system]) {
                this.db.prepare('INSERT OR IGNORE INTO patient_identifiers (patient_id, system, value, is_primary) VALUES (?, ?, ?, 0)')
                    .run(patientId, system, now[system]);
            }
        }
    }

    findPatientByAbhaAddress(address: string) {
        const value = String(address || '').trim();
        if (!value) return null;
        return this.db.prepare(
            'SELECT * FROM patients WHERE abha_address IS NOT NULL AND LOWER(abha_address) = LOWER(?) LIMIT 1'
        ).get(value) ?? null;
    }

    // LAN-facing aliases: browser sessions call these names through
    // /api/ipc; they delegate to the canonical operations above.
    abdmGetShareTokens() {
        return this.getPendingShareTokens();
    }

    findPatientByAbha(payload: any) {
        const args = payload || {};
        return this.findPatientByAbhaAddress(args.abhaAddress);
    }

    abdmAcceptShareToken(payload: any, actingUserId?: number) {
        const args = payload || {};
        return this.acceptShareToken(args.tokenId ?? args.id, actingUserId);
    }

    // Care context references (`OP-YYYY-NNNN`) durably link an encounter to
    // its ABDM care context. Numbers come from a per-year sequence table —
    // never from MAX() over visits — so deleting an encounter can never
    // cause its externally visible reference to be reused. Called inside the
    // encounter transactions, so concurrent begins cannot share a number.
    private nextCareContextRef(): string {
        const year = new Date().getFullYear();
        if (this.series?.apart) {
            // Its own counter: the shared one is another device's to move.
            const period = `${year}-D${this.series.device}`;
            const row = this.db.prepare(`INSERT INTO facility_sequences (facility_id, kind, period, last_no) VALUES (?, 'care', ?, 1)
                ON CONFLICT(facility_id, kind, period) DO UPDATE SET last_no = last_no + 1 RETURNING last_no`)
                .get(DEFAULT_FACILITY_ID, period) as any;
            return `OP-${year}-D${this.series.device}-${String(Number(row.last_no)).padStart(4, '0')}`;
        }
        this.db.prepare(
            `INSERT INTO care_context_seq (year, last_no) VALUES (?, 0)
             ON CONFLICT(year) DO NOTHING`
        ).run(year);
        const row = this.db.prepare(
            `UPDATE care_context_seq SET last_no = last_no + 1 WHERE year = ? RETURNING last_no`
        ).get(year) as any;
        return `OP-${year}-${String(Number(row?.last_no || 0)).padStart(4, '0')}`;
    }

    // Scan & Share intake: stores a gateway profile-share callback as a
    // numbered queue token. Numbers restart daily; tokens expire after
    // 15 minutes so a stale scan never blocks the dock.
    receiveAbhaShare(payload: any, actingUserId?: number) {
        const name = String(payload?.name || payload?.patientName || '').trim();
        if (!name) throw new Error('Shared profile must include a patient name.');
        if (name.length > 200) throw new Error('Shared profile name is too long.');
        const abhaAddress = payload?.abhaAddress ? String(payload.abhaAddress).trim() : null;
        if (abhaAddress && (abhaAddress.length > 100 || !/^[\w.-]+@[A-Za-z]{2,}$/.test(abhaAddress))) {
            throw new Error('Shared profile health ID looks invalid.');
        }
        const mobile = payload?.mobile ? String(payload.mobile).trim() : null;
        if (mobile && mobile.length > 20) throw new Error('Shared profile mobile number is too long.');
        const record = this.db.transaction(() => {
            const today = (this.db.prepare(`SELECT date('now', 'localtime') AS today`).get() as any).today;
            const maxNo = (this.db.prepare(
                'SELECT COALESCE(MAX(token_no), 0) AS maxNo FROM abdm_share_tokens WHERE token_date = ? AND facility_id = ?'
            ).get(today, this.facilityId()) as any).maxNo;
            const result = this.db.prepare(`
                INSERT INTO abdm_share_tokens (
                    token_no, token_date, patient_name, age, gender, mobile,
                    abha_address, abha_name, raw_payload, status, expires_at, facility_id
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', datetime('now', '+15 minutes'), ?)
            `).run(
                Number(maxNo) + 1,
                today,
                name,
                payload?.age != null ? Number(payload.age) : null,
                payload?.gender ? String(payload.gender) : null,
                payload?.mobile ? String(payload.mobile) : null,
                payload?.abhaAddress ? String(payload.abhaAddress) : null,
                payload?.abhaName ? String(payload.abhaName) : null,
                JSON.stringify(payload || {}),
                this.facilityId()
            );
            const row = this.db.prepare('SELECT * FROM abdm_share_tokens WHERE id = ?')
                .get(Number(result.lastInsertRowid));
            this.logAudit('INSERT', 'abdm_share_tokens', Number(result.lastInsertRowid),
                actingUserId, `Scan & Share token #${Number(maxNo) + 1} for ${name}`);
            return row;
        });
        return record.immediate();
    }

    getPendingShareTokens() {
        this.db.prepare(`UPDATE abdm_share_tokens SET status = 'expired'
            WHERE status = 'pending' AND expires_at <= CURRENT_TIMESTAMP`).run();
        return this.db.prepare(`SELECT * FROM abdm_share_tokens
            WHERE status = 'pending' AND facility_id = ? ORDER BY id ASC`).all(this.facilityId());
    }

    acceptShareToken(id: number, actingUserId?: number) {
        const accept = this.db.transaction(() => {
            const token = this.db.prepare('SELECT * FROM abdm_share_tokens WHERE id = ?').get(Number(id)) as any;
            this.assertSameFacility(token, 'Scan & Share token');
            if (!token || token.status !== 'pending') {
                throw new Error('Token was already handled or has expired.');
            }
            // The listing sweep may not have run since expiry: enforce the
            // deadline inside the acceptance transaction itself.
            const expired = this.db.prepare(`SELECT 1 FROM abdm_share_tokens
                WHERE id = ? AND expires_at <= CURRENT_TIMESTAMP`).get(token.id) as any;
            if (expired) {
                this.db.prepare(`UPDATE abdm_share_tokens SET status = 'expired' WHERE id = ?`).run(token.id);
                throw new Error('Token has expired. Ask the patient to scan again.');
            }
            this.db.prepare(`UPDATE abdm_share_tokens SET status = 'accepted' WHERE id = ?`).run(token.id);
            this.logAudit('UPDATE', 'abdm_share_tokens', token.id, actingUserId,
                `Accepted Scan & Share token #${token.token_no} for ${token.patient_name}`);
            return this.db.prepare('SELECT * FROM abdm_share_tokens WHERE id = ?').get(token.id);
        });
        return accept.immediate();
    }

    // ABDM callback inbox: gateway notifications (consent events, data-share
    // notices, link confirmations) land here for explicit human handling.
    // M3 enumerates consent kinds; requestId makes gateway retries idempotent.
    receiveInboxCallback(kind: string, payload: any, actingUserId?: number, requestId?: string) {
        const cleanKind = String(kind || '').trim().slice(0, 64);
        if (!cleanKind) throw new Error('Callback kind is required.');
        const cleanRequestId = String(requestId || (payload as any)?.requestId || '').trim().slice(0, 128) || null;
        if (cleanRequestId) {
            const existing = this.db.prepare(
                `SELECT * FROM abdm_inbox WHERE kind = ? AND request_id = ?`
            ).get(cleanKind, cleanRequestId) as any;
            if (existing) return existing;
        }
        const body = JSON.stringify(payload ?? null);
        if (body.length > 8192) throw new Error('Callback payload is too large.');
        let rowId: number;
        try {
            const result = this.db.prepare(
                `INSERT INTO abdm_inbox (kind, payload, request_id, facility_id) VALUES (?, ?, ?, ?)`
            ).run(cleanKind, body, cleanRequestId, this.facilityId());
            rowId = Number(result.lastInsertRowid);
        } catch (e) {
            // Lost race with a duplicate delivery: return the winner.
            if (!cleanRequestId) throw e;
            const winner = this.db.prepare(
                `SELECT * FROM abdm_inbox WHERE kind = ? AND request_id = ?`
            ).get(cleanKind, cleanRequestId) as any;
            if (!winner) throw e;
            return winner;
        }
        const row = this.db.prepare('SELECT * FROM abdm_inbox WHERE id = ?').get(rowId);
        this.logAudit('INSERT', 'abdm_inbox', rowId,
            actingUserId, `ABDM callback (${cleanKind}) queued`);
        return row;
    }

    getPendingInbox() {
        return this.db.prepare(`SELECT * FROM abdm_inbox
            WHERE status = 'pending' AND facility_id = ? ORDER BY id ASC`).all(this.facilityId());
    }

    ackInbox(id: number, actingUserId?: number) {
        const ack = this.db.transaction(() => {
            const row = this.db.prepare('SELECT * FROM abdm_inbox WHERE id = ?').get(Number(id)) as any;
            this.assertSameFacility(row, 'Callback');
            if (!row || row.status !== 'pending') {
                throw new Error('Callback was already handled.');
            }
            this.db.prepare(`UPDATE abdm_inbox SET status = 'handled' WHERE id = ?`).run(row.id);
            this.logAudit('UPDATE', 'abdm_inbox', row.id, actingUserId,
                `Acknowledged ABDM callback (${row.kind})`);
            return this.db.prepare('SELECT * FROM abdm_inbox WHERE id = ?').get(row.id);
        });
        return ack.immediate();
    }

    /** Enumerated M3 consent-notification kinds carried on the inbox channel. */
    static readonly inboxConsentKinds = [
        'consent-requested',
        'consent-granted',
        'consent-denied',
        'consent-expired',
        'consent-revoked',
        'data-ready'
    ] as const;

    static readonly consentStatuses = ['requested', 'granted', 'denied', 'expired', 'revoked', 'failed'] as const;

    /** Records an HIU consent request; returns the stored row. */
    createConsentRequest(input: {
        patientId?: number | null;
        abhaAddress: string;
        hiTypes: string[];
        dateFrom?: string | null;
        dateTo?: string | null;
        gatewayRequestId?: string | null;
        doctorId?: number | null;
    }, actingUserId?: number) {
        const abhaAddress = String(input?.abhaAddress || '').trim();
        if (!abhaAddress) throw new Error('Health ID is required for a consent request.');
        const hiTypes = Array.isArray(input?.hiTypes)
            ? input.hiTypes.map((t) => String(t || '').trim()).filter(Boolean)
            : [];
        if (hiTypes.length === 0) throw new Error('At least one health information type is required.');
        const patientId = input?.patientId ?? null;
        if (patientId != null) {
            // The address must belong to the patient: never cache outside
            // records against the wrong chart.
            const patient = this.db.prepare(
                'SELECT abha_address FROM patients WHERE id = ?').get(Number(patientId)) as any;
            if (!patient) throw new Error('Patient not found for this consent request.');
            const linked = String(patient.abha_address || '').trim().toLowerCase();
            if (linked && linked !== abhaAddress.toLowerCase()) {
                throw new Error('Health ID does not belong to this patient.');
            }
        }
        const gatewayRequestId = String(input?.gatewayRequestId || '').trim().slice(0, 128) || null;
        const result = this.db.prepare(`
            INSERT INTO abdm_consents (
                patient_id, abha_address, hi_types, date_from, date_to,
                status, gateway_request_id, facility_id, requested_by, doctor_id
            ) VALUES (?, ?, ?, ?, ?, 'requested', ?, ?, ?, ?)
        `).run(
            patientId, abhaAddress, JSON.stringify(hiTypes),
            input?.dateFrom || null, input?.dateTo || null, gatewayRequestId, this.facilityId(),
            actingUserId ?? null, this.clinicianId(input?.doctorId)
        );
        const row = this.db.prepare('SELECT * FROM abdm_consents WHERE id = ?')
            .get(Number(result.lastInsertRowid));
        this.logAudit('INSERT', 'abdm_consents', Number(result.lastInsertRowid),
            actingUserId, `HIU consent requested for ${abhaAddress}`);
        return row;
    }

    /**
     * HIU consents belong to the facility that requested them (its HIU ID);
     * callbacks arrive in that facility's mailbox, so every read is scoped.
     */
    getConsents(patientId?: number | null) {
        const rows = (patientId != null
            ? this.db.prepare(`SELECT * FROM abdm_consents
                WHERE patient_id = ? AND facility_id = ? ORDER BY id DESC`).all(Number(patientId), this.facilityId())
            : this.db.prepare(`SELECT * FROM abdm_consents WHERE facility_id = ? ORDER BY id DESC`)
                .all(this.facilityId())) as any[];
        return rows.map((row) => ({ ...row, granted_hi_types: this.grantedHiTypes(Number(row.id)) }));
    }

    /** What the patient's grant covers, across its artefacts; empty until their details arrive. */
    private grantedHiTypes(consentId: number): string[] {
        const types = new Set<string>();
        for (const artefact of this.getHiuArtefacts(consentId)) {
            // Text from the gateway, cut to the column limit: a bad value
            // must not take the whole consent list down with it.
            try {
                const granted = JSON.parse(artefact.hi_types || '[]');
                if (Array.isArray(granted)) for (const type of granted) types.add(String(type));
            } catch {
                continue;
            }
        }
        return [...types];
    }

    getConsentByRequestId(gatewayRequestId: string) {
        const id = String(gatewayRequestId || '').trim();
        if (!id) return null;
        // Our REQUEST-ID first, then the consent manager's own request ID (on-init).
        const facilityId = this.facilityId();
        return (this.db.prepare(`SELECT * FROM abdm_consents
            WHERE gateway_request_id = ? AND facility_id = ?`).get(id, facilityId)
            ?? this.db.prepare(`SELECT * FROM abdm_consents
            WHERE consent_request_id = ? AND facility_id = ? ORDER BY id DESC LIMIT 1`).get(id, facilityId)) as any;
    }

    getConsentById(id: number) {
        return this.db.prepare('SELECT * FROM abdm_consents WHERE id = ? AND facility_id = ?')
            .get(Number(id), this.facilityId()) as any;
    }

    /** Moves a consent to granted/denied/expired; records the gateway handle. */
    updateConsentStatus(id: number, status: string, consentHandle?: string | null, actingUserId?: number) {
        const next = String(status || '').trim().toLowerCase();
        if (!(DatabaseService.consentStatuses as readonly string[]).includes(next)) {
            throw new Error(`Unknown consent status: ${status}`);
        }
        const existing = this.getConsentById(id);
        if (!existing) throw new Error('Consent request not found.');
        // Terminal states never reopen: a replayed grant after deny/expire
        // must not restore fetching. A fresh grant needs a fresh request.
        if (['denied', 'expired', 'revoked', 'failed'].includes(existing.status) && next !== existing.status) {
            throw new Error(`Consent is ${existing.status}; a new request is required.`);
        }
        this.db.prepare(`UPDATE abdm_consents
            SET status = ?, consent_handle = COALESCE(?, consent_handle), updated_at = CURRENT_TIMESTAMP
            WHERE id = ?`).run(next, consentHandle ?? null, Number(id));
        const row = this.db.prepare('SELECT * FROM abdm_consents WHERE id = ?').get(Number(id));
        this.logAudit('UPDATE', 'abdm_consents', Number(id), actingUserId, `HIU consent ${next}`);
        if (next !== existing.status && next !== 'requested') this.notifyConsent(Number(id), `consent-${next}`);
        // Withdrawn or expired: the records go now, not at their retention date.
        if (next === 'expired' || next === 'revoked') this.expireFetchedRecords();
        return row;
    }

    /** The id, if it is a doctor or administrator here; the page cannot name anyone else. */
    private clinicianId(value: unknown): number | null {
        const id = Number(value) || 0;
        const role = id > 0 ? this.getFacilityRole(id, this.facilityId()) : null;
        return role === 'doctor' || role === 'admin' ? id : null;
    }

    /** Told after a notification is saved, so open pages can refetch. */
    onNotification: (() => void) | null = null;

    /**
     * Tells whoever sent a consent request, and the doctor it names. A repeat
     * of the same news (more records for one consent) turns it unread again.
     */
    private notifyConsent(consentId: number, kind: string): void {
        const consent = this.db.prepare(
            'SELECT facility_id, requested_by, doctor_id FROM abdm_consents WHERE id = ?').get(consentId) as any;
        const users = new Set<number>([consent?.requested_by, consent?.doctor_id].map(Number).filter((id) => id > 0));
        if (users.size === 0) return;
        const save = this.db.prepare(`INSERT INTO user_notifications (user_id, facility_id, kind, consent_id)
            VALUES (?, ?, ?, ?) ON CONFLICT(user_id, kind, consent_id)
            DO UPDATE SET read_at = NULL, created_at = CURRENT_TIMESTAMP`);
        for (const userId of users) save.run(userId, Number(consent.facility_id), kind, consentId);
        this.db.prepare(`DELETE FROM user_notifications WHERE created_at < datetime('now', '-90 days')`).run();
        this.onNotification?.();
    }

    /** The signed-in person's own notifications at this facility, newest first. */
    getMyNotifications(userId: number) {
        const scope = [Number(userId), this.facilityId()];
        const items = this.db.prepare(`SELECT n.id, n.kind, n.created_at, n.read_at,
                c.patient_id, c.abha_address, p.name AS patient_name
            FROM user_notifications n
            JOIN abdm_consents c ON c.id = n.consent_id
            LEFT JOIN patients p ON p.id = c.patient_id
            WHERE n.user_id = ? AND n.facility_id = ?
            ORDER BY n.created_at DESC, n.id DESC LIMIT 30`).all(...scope) as any[];
        const { unread } = this.db.prepare(`SELECT COUNT(*) AS unread FROM user_notifications
            WHERE user_id = ? AND facility_id = ? AND read_at IS NULL`).get(...scope) as any;
        return { items, unread: Number(unread) };
    }

    /** Marks one of the person's own notifications read, or all of them. */
    markNotificationsRead(id: number | null, userId: number) {
        this.db.prepare(`UPDATE user_notifications SET read_at = CURRENT_TIMESTAMP
            WHERE user_id = ? AND facility_id = ? AND read_at IS NULL AND (? IS NULL OR id = ?)`)
            .run(Number(userId), this.facilityId(), id ?? null, id ?? null);
        return this.getMyNotifications(userId);
    }

    /** Records the consent manager's ID for a request it accepted (on-init). */
    setConsentRequestId(id: number, consentRequestId: string) {
        this.db.prepare(`UPDATE abdm_consents SET consent_request_id = ?, updated_at = CURRENT_TIMESTAMP
            WHERE id = ? AND facility_id = ?`).run(String(consentRequestId).slice(0, 128), Number(id), this.facilityId());
        return this.getConsentById(id);
    }

    /** Marks a request the consent manager refused; the error is shown to the desk. */
    failConsentRequest(id: number, error: string, actingUserId?: number) {
        const existing = this.getConsentById(id);
        if (!existing) throw new Error('Consent request not found.');
        if (existing.status !== 'requested') return existing;
        this.db.prepare(`UPDATE abdm_consents SET status = 'failed', error = ?, updated_at = CURRENT_TIMESTAMP
            WHERE id = ?`).run(String(error || 'Refused by the consent manager.').slice(0, 500), Number(id));
        this.logAudit('UPDATE', 'abdm_consents', Number(id), actingUserId, 'HIU consent request failed');
        this.notifyConsent(Number(id), 'consent-failed');
        return this.getConsentById(id);
    }

    /** Removes a request the gateway never accepted, so it does not linger as pending. */
    discardConsentRequest(id: number) {
        this.db.prepare(`DELETE FROM abdm_consents WHERE id = ? AND status = 'requested'
            AND consent_request_id IS NULL AND facility_id = ?`).run(Number(id), this.facilityId());
    }

    /** Saves the consent artefacts a grant (or revocation) names; one per HIP. */
    saveHiuArtefacts(consentId: number, artefactIds: string[], status: string) {
        const consent = this.getConsentById(consentId);
        if (!consent) throw new Error('Consent request not found.');
        const save = this.db.transaction(() => {
            for (const raw of artefactIds) {
                const id = String(raw || '').trim().slice(0, 128);
                if (!id) continue;
                const owner = this.db.prepare('SELECT facility_id FROM abdm_hiu_artefacts WHERE id = ?').get(id) as any;
                if (owner && Number(owner.facility_id) !== Number(consent.facility_id)) continue;
                this.db.prepare(`INSERT INTO abdm_hiu_artefacts (id, consent_id, status, facility_id) VALUES (?, ?, ?, ?)
                    ON CONFLICT(id) DO UPDATE SET status = excluded.status, updated_at = CURRENT_TIMESTAMP`)
                    .run(id, Number(consentId), status, Number(consent.facility_id));
            }
        });
        (save as any).immediate ? (save as any).immediate() : (save as any)();
        return this.getHiuArtefacts(consentId);
    }

    getHiuArtefacts(consentId: number) {
        return this.db.prepare(`SELECT * FROM abdm_hiu_artefacts WHERE consent_id = ? AND facility_id = ?
            ORDER BY created_at, id`).all(Number(consentId), this.facilityId()) as any[];
    }

    /** The artefact a gateway callback refers to, by the REQUEST-ID it echoes or a transfer ID. */
    findHiuArtefact(field: 'id' | 'fetch_request_id' | 'hi_request_id' | 'transaction_id', value: string) {
        const lookups: Record<string, string> = {
            id: 'SELECT * FROM abdm_hiu_artefacts WHERE id = ? AND facility_id = ? LIMIT 1',
            fetch_request_id: 'SELECT * FROM abdm_hiu_artefacts WHERE fetch_request_id = ? AND facility_id = ? LIMIT 1',
            hi_request_id: 'SELECT * FROM abdm_hiu_artefacts WHERE hi_request_id = ? AND facility_id = ? LIMIT 1',
            transaction_id: 'SELECT * FROM abdm_hiu_artefacts WHERE transaction_id = ? AND facility_id = ? LIMIT 1'
        };
        const sql = Object.prototype.hasOwnProperty.call(lookups, field) ? lookups[field] : null;
        if (!sql) throw new Error('Unknown artefact lookup.');
        const clean = String(value || '').trim();
        if (!clean) return null;
        return (this.db.prepare(sql).get(clean, this.facilityId()) ?? null) as any;
    }

    updateHiuArtefact(id: string, patch: Record<string, string | null>) {
        const current = this.findHiuArtefact('id', id);
        if (!current) return null;
        const columns = ['status', 'hip_id', 'date_from', 'date_to', 'data_erase_at', 'fetch_request_id',
            'hi_request_id', 'transaction_id', 'transfer_status', 'error', 'hi_types'];
        const changes = Object.keys(patch || {}).filter((key) => columns.includes(key));
        if (changes.length === 0) return current;
        const next = (key: string) => {
            if (!changes.includes(key)) return current[key] ?? null;
            const value = patch[key];
            return value == null ? null : String(value).slice(0, 500);
        };
        this.db.prepare(`UPDATE abdm_hiu_artefacts SET status = ?, hip_id = ?, date_from = ?, date_to = ?,
            data_erase_at = ?, fetch_request_id = ?, hi_request_id = ?, transaction_id = ?, transfer_status = ?,
            error = ?, hi_types = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND facility_id = ?`)
            .run(...columns.map(next), String(id), this.facilityId());
        // A withdrawal that names only the artefact still ends its consent.
        if (changes.includes('status') && (patch['status'] === 'revoked' || patch['status'] === 'expired')) {
            const consent = this.getConsentById(Number(current.consent_id));
            if (consent && ['requested', 'granted'].includes(consent.status)) {
                this.updateConsentStatus(Number(consent.id), patch['status'] as string);
            } else {
                this.expireFetchedRecords();
            }
        }
        return this.findHiuArtefact('id', id);
    }

    /** Name and registry number of the clinician asking for records, for the consent request. */
    getHiuRequester(userId?: number | null): { name: string; hprId: string | null; licenseNumber: string | null } {
        const user = userId != null
            ? this.db.prepare('SELECT name, username, abdm_hpr_id, license_number FROM users WHERE id = ?').get(Number(userId)) as any
            : null;
        const settings = this.settingsView(['doctor_name']) as any;
        return {
            name: String(user?.name || settings?.doctor_name || user?.username || 'Clinic').trim(),
            // The doctor's own numbers only: a clinic-wide one would name the wrong doctor.
            hprId: String(user?.abdm_hpr_id || '').trim() || null,
            licenseNumber: String(user?.license_number || '').trim() || null
        };
    }

    // ABDM HIP (#163): the patients and visits this clinic offers to the
    // patient's health app, and the links and consents that follow.

    /**
     * Candidates for a discovery request: the patient holding this health ID,
     * or else patients matching mobile, gender and (when given) birth year.
     */
    findHipPatients(query: { abhaAddress?: string | null; abhaNumber?: string | null; mobile?: string | null; gender?: string | null; yearOfBirth?: number | null }) {
        const address = String(query?.abhaAddress || '').trim();
        if (address) {
            const rows = this.db.prepare(`SELECT * FROM patients WHERE merged_into IS NULL AND COALESCE(active, 1) != 0
                AND abha_address IS NOT NULL AND LOWER(abha_address) = LOWER(?)`).all(address) as any[];
            if (rows.length > 0) return { matchedBy: 'ABHA_ADDRESS', patients: rows };
        }
        const number = String(query?.abhaNumber || '').replace(/\D/g, '');
        if (number.length === 14) {
            const rows = (this.db.prepare(`SELECT * FROM patients WHERE merged_into IS NULL AND COALESCE(active, 1) != 0 AND abha_number IS NOT NULL`).all() as any[])
                .filter((row) => String(row.abha_number).replace(/\D/g, '') === number);
            if (rows.length > 0) return { matchedBy: 'ABHA_NUMBER', patients: rows };
        }
        const mobile = String(query?.mobile || '').replace(/\D/g, '').slice(-10);
        if (mobile.length !== 10) return { matchedBy: null, patients: [] };
        const gender = String(query?.gender || '').trim().charAt(0).toUpperCase();
        const year = Number(query?.yearOfBirth);
        const thisYear = new Date().getFullYear();
        const rows = (this.db.prepare(`SELECT * FROM patients WHERE merged_into IS NULL AND COALESCE(active, 1) != 0 AND mobile IS NOT NULL`).all() as any[])
            .filter((row) => String(row.mobile).replace(/\D/g, '').slice(-10) === mobile)
            .filter((row) => !gender || String(row.gender || '').trim().charAt(0).toUpperCase() === gender)
            .filter((row) => {
                if (!Number.isInteger(year) || year < 1900) return true;
                const dobYear = row.dob ? Number(String(row.dob).slice(0, 4)) : null;
                const known = dobYear ?? (row.age != null ? thisYear - Number(row.age) : null);
                return known != null && Math.abs(known - year) <= 1;
            });
        return { matchedBy: rows.length > 0 ? 'MOBILE' : null, patients: rows };
    }

    /** A patient by the reference this clinic gave the gateway (MRN, UUID or row ID). */
    findHipPatientByReference(reference: string) {
        const ref = String(reference || '').trim();
        if (!ref) return null;
        return (this.db.prepare(`SELECT * FROM patients WHERE merged_into IS NULL
            AND (mrn = ? OR uuid = ? OR CAST(id AS TEXT) = ?) LIMIT 1`).get(ref, ref, ref) ?? null) as any;
    }

    /** Finished visits with a care context reference, newest first. */
    getHipCareContexts(patientId: number) {
        return this.db.prepare(`SELECT id, care_context_ref, date, diagnosis FROM visits
            WHERE patient_id = ? AND status = 'finished' AND care_context_ref IS NOT NULL AND facility_id = ?
            ORDER BY date DESC, id DESC`).all(Number(patientId), this.facilityId()) as any[];
    }

    getHipLinkedRefs(abhaAddress: string): string[] {
        return (this.db.prepare(`SELECT care_context_ref FROM abdm_hip_links WHERE LOWER(abha_address) = LOWER(?) AND facility_id = ?`)
            .all(String(abhaAddress || '').trim(), this.facilityId()) as any[]).map((row) => row.care_context_ref);
    }

    /** The health ID each of these care contexts is linked to, if any. */
    getHipLinkAddresses(refs: string[]): Record<string, string> {
        const out: Record<string, string> = {};
        const read = this.db.prepare('SELECT abha_address FROM abdm_hip_links WHERE care_context_ref = ? AND facility_id = ?');
        for (const ref of refs) {
            const row = read.get(String(ref), this.facilityId()) as any;
            if (row) out[String(ref)] = String(row.abha_address);
        }
        return out;
    }

    saveHipLinks(abhaAddress: string, patientId: number | null, refs: string[], via: 'patient' | 'clinic', actingUserId?: number) {
        const address = String(abhaAddress).trim().toLowerCase();
        const save = this.db.transaction(() => {
            for (const ref of refs) {
                const existing = this.db.prepare('SELECT abha_address FROM abdm_hip_links WHERE care_context_ref = ?').get(String(ref)) as any;
                if (existing && existing.abha_address !== address) throw new Error(`Care context ${ref} is already linked to another health ID.`);
                this.db.prepare(`INSERT OR IGNORE INTO abdm_hip_links (care_context_ref, abha_address, patient_id, via, facility_id)
                    VALUES (?, ?, ?, ?, ?)`).run(String(ref), address, patientId, via, this.facilityId());
            }
        });
        (save as any).immediate ? (save as any).immediate() : (save as any)();
        this.logAudit('ABHA_LINK', 'abdm_hip_links', Number(patientId || 0), actingUserId,
            `Linked ${refs.length} care context(s) to ${abhaAddress} (${via})`);
    }

    saveHipLinkRequest(row: { linkRef: string; transactionId: string | null; abhaAddress: string; patientId: number; refs: string[]; otpHash: string; expiresAt: number }) {
        this.db.prepare(`INSERT INTO abdm_hip_link_requests
            (link_ref, transaction_id, abha_address, patient_id, care_context_refs, otp_hash, expires_at, facility_id)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(row.linkRef, row.transactionId, row.abhaAddress, row.patientId,
            JSON.stringify(row.refs), row.otpHash, row.expiresAt, this.facilityId());
    }

    saveHipDiscovery(row: { transactionId: string; abhaAddress: string; patientId: number; discoveredAt: number }) {
        this.db.prepare(`INSERT OR REPLACE INTO abdm_hip_discoveries (transaction_id, abha_address, patient_id, discovered_at, facility_id)
            VALUES (?, ?, ?, ?, ?)`).run(String(row.transactionId), String(row.abhaAddress).toLowerCase(), Number(row.patientId), Number(row.discoveredAt), this.facilityId());
    }

    getHipDiscovery(transactionId: string) {
        return (this.db.prepare('SELECT * FROM abdm_hip_discoveries WHERE transaction_id = ? AND facility_id = ?')
            .get(String(transactionId || ''), this.facilityId()) ?? null) as any;
    }

    /** Once a link attempt ends, its entry leaves the desk inbox. */
    closeHipLinkOtp(linkRef: string) {
        this.db.prepare(`UPDATE abdm_inbox SET status = 'handled'
            WHERE kind = 'hip-link-otp' AND request_id = ? AND facility_id = ?`).run(String(linkRef || ''), this.facilityId());
    }

    getHipLinkRequest(linkRef: string) {
        return (this.db.prepare('SELECT * FROM abdm_hip_link_requests WHERE link_ref = ? AND facility_id = ?')
            .get(String(linkRef || ''), this.facilityId()) ?? null) as any;
    }

    updateHipLinkRequest(linkRef: string, patch: { attempts?: number; status?: string }) {
        this.db.prepare(`UPDATE abdm_hip_link_requests SET attempts = COALESCE(?, attempts), status = COALESCE(?, status)
            WHERE link_ref = ? AND facility_id = ?`).run(patch.attempts ?? null, patch.status ?? null, String(linkRef), this.facilityId());
    }

    /** Saves (or updates the status of) a consent artefact granted to another facility. */
    saveHipConsent(row: { consentId: string; status: string; abhaAddress: string | null; hiTypes: string[]; refs: string[];
        dateFrom: string | null; dateTo: string | null; dataEraseAt: string | null }) {
        this.db.prepare(`INSERT INTO abdm_hip_consents
            (consent_id, status, abha_address, hi_types, care_context_refs, date_from, date_to, data_erase_at, facility_id)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(consent_id) DO UPDATE SET status = excluded.status,
                abha_address = COALESCE(excluded.abha_address, abha_address),
                hi_types = CASE WHEN excluded.status = 'GRANTED' THEN excluded.hi_types ELSE hi_types END,
                care_context_refs = CASE WHEN excluded.status = 'GRANTED' THEN excluded.care_context_refs ELSE care_context_refs END,
                date_from = CASE WHEN excluded.status = 'GRANTED' THEN excluded.date_from ELSE date_from END,
                date_to = CASE WHEN excluded.status = 'GRANTED' THEN excluded.date_to ELSE date_to END,
                data_erase_at = CASE WHEN excluded.status = 'GRANTED' THEN excluded.data_erase_at ELSE data_erase_at END,
                updated_at = CURRENT_TIMESTAMP
            -- A revoked, expired or denied consent never comes back, even if
            -- an older GRANTED notification arrives late.
            WHERE abdm_hip_consents.status NOT IN ('REVOKED', 'EXPIRED', 'DENIED')
                AND abdm_hip_consents.facility_id = excluded.facility_id`)
            .run(row.consentId, row.status, row.abhaAddress, JSON.stringify(row.hiTypes), JSON.stringify(row.refs),
                row.dateFrom, row.dateTo, row.dataEraseAt, this.facilityId());
        this.logAudit('UPDATE', 'abdm_hip_consents', 0, undefined, `HIP consent ${row.consentId} ${row.status}`);
    }

    getHipConsent(consentId: string) {
        return (this.db.prepare('SELECT * FROM abdm_hip_consents WHERE consent_id = ? AND facility_id = ?')
            .get(String(consentId || ''), this.facilityId()) ?? null) as any;
    }

    saveHipRequest(row: { requestId: string; kind: 'token' | 'link'; abhaAddress: string; patientId: number | null; refs: string[] }) {
        this.db.prepare(`INSERT INTO abdm_hip_requests (request_id, kind, abha_address, patient_id, care_context_refs, facility_id)
            VALUES (?, ?, ?, ?, ?, ?)`).run(row.requestId, row.kind, row.abhaAddress, row.patientId, JSON.stringify(row.refs), this.facilityId());
    }

    getHipRequest(requestId: string) {
        return (this.db.prepare('SELECT * FROM abdm_hip_requests WHERE request_id = ? AND facility_id = ?')
            .get(String(requestId || ''), this.facilityId()) ?? null) as any;
    }

    updateHipRequest(requestId: string, status: string, error: string | null = null) {
        this.db.prepare(`UPDATE abdm_hip_requests SET status = ?, error = ?, updated_at = CURRENT_TIMESTAMP
            WHERE request_id = ? AND facility_id = ?`).run(status, error ? String(error).slice(0, 500) : null, String(requestId), this.facilityId());
    }

    /**
     * Everything the FHIR serializer needs for one care context, read from
     * the chart; null when no finished visit carries this reference.
     */
    getHipEncounterExport(careContextRef: string) {
        const visit = this.db.prepare(`SELECT id, patient_id FROM visits
            WHERE care_context_ref = ? AND status = 'finished' AND facility_id = ?`).get(String(careContextRef || ''), this.facilityId()) as any;
        if (!visit) return null;
        const full = (this.getVisits(Number(visit.patient_id)) as any[]).find((v) => Number(v.id) === Number(visit.id));
        const patient = this.getPatientById(Number(visit.patient_id)) as any;
        if (!full || !patient) return null;
        const doctor = full.doctor_id != null
            ? this.db.prepare('SELECT id, name, license_number, specialty, abdm_hpr_id FROM users WHERE id = ?').get(Number(full.doctor_id)) as any
            : null;
        const settings = (this.settingsView(['clinic_name', 'doctor_name', 'abdm_hfr_id'], full.facility_id) ?? {}) as any;
        return {
            visit: full,
            patient,
            doctor: doctor ?? { id: full.doctor_id ?? 0, name: full.doctor_name || settings.doctor_name || 'Doctor' },
            clinic: { name: settings.clinic_name || 'Clinic', hfrId: settings.abdm_hfr_id || null },
            allergies: this.getAllergies(Number(visit.patient_id)) as any[],
            conditions: this.getConditions(Number(visit.patient_id)) as any[]
        };
    }

    /** The visit a clinician links to the patient's health ID from the chart. */
    getHipVisit(visitId: number) {
        return (this.db.prepare(`SELECT v.id, v.care_context_ref, v.date, v.status, p.id AS patient_id, p.name, p.gender,
            p.dob, p.age, p.abha_address, p.abha_number FROM visits v JOIN patients p ON p.id = v.patient_id
            WHERE v.id = ? AND v.facility_id = ?`).get(Number(visitId), this.facilityId()) ?? null) as any;
    }

    /** Stores a decrypted inbound bundle against a consent (retention set by caller). */
    storeFetchedRecord(input: {
        consentId?: number | null;
        patientId?: number | null;
        careContextRef?: string | null;
        bundleJson: string;
        expiresAt?: string | null;
    }, actingUserId?: number) {
        const [row] = this.storeFetchedRecordBatch([input], actingUserId);
        return row;
    }

    /**
     * Stores a push batch atomically: every record commits or none does, and
     * retried pushes land idempotently on the (consent, content-hash) key.
     * Returns one row per input, in order.
     */
    storeFetchedRecordBatch(inputs: Array<{
        consentId?: number | null;
        patientId?: number | null;
        careContextRef?: string | null;
        bundleJson: string;
        expiresAt?: string | null;
    }>, actingUserId?: number) {
        const prepared = (inputs || []).map((input) => {
            const bundleJson = String(input?.bundleJson || '');
            if (!bundleJson) throw new Error('A record bundle is required.');
            JSON.parse(bundleJson);
            const consentId = input?.consentId ?? null;
            // A record lives at its consent's facility; refuse one for a consent elsewhere.
            if (consentId != null && !this.getConsentById(Number(consentId))) {
                throw new Error('Consent request not found.');
            }
            return {
                consentId,
                patientId: input?.patientId ?? null,
                careContextRef: input?.careContextRef || null,
                bundleJson,
                sha: createHash('sha256').update(bundleJson, 'utf8').digest('hex'),
                expiresAt: input?.expiresAt || null
            };
        });
        const arrived = new Set<number>();
        const storeAll = this.db.transaction(() => {
            const rows: any[] = [];
            for (const record of prepared) {
                const { changes } = this.db.prepare(`
                    INSERT INTO abdm_fetched_records (
                        consent_id, patient_id, care_context_ref, bundle_json,
                        bundle_sha256, status, expires_at, facility_id
                    ) VALUES (?, ?, ?, ?, ?, 'cached', ?, ?)
                    ON CONFLICT(consent_id, bundle_sha256) DO NOTHING
                `).run(
                    record.consentId, record.patientId, record.careContextRef,
                    record.bundleJson, record.sha, record.expiresAt, this.facilityId()
                );
                if (changes > 0 && record.consentId != null) arrived.add(Number(record.consentId));
                rows.push(this.db.prepare(`SELECT * FROM abdm_fetched_records
                    WHERE consent_id IS ? AND bundle_sha256 = ? AND facility_id = ?`)
                    .get(record.consentId, record.sha, this.facilityId()));
            }
            return rows;
        });
        const rows = (storeAll as any).immediate ? (storeAll as any).immediate() : (storeAll as any)();
        this.logAudit('INSERT', 'abdm_fetched_records', rows.length > 0 ? Number(rows[0].id) : 0,
            actingUserId, `HIU push cached (${rows.length} record(s))`);
        for (const consentId of arrived) this.notifyConsent(consentId, 'records-arrived');
        return rows;
    }

    getFetchedRecords(patientId: number, includeExpired = false) {
        return this.db.prepare(`SELECT * FROM abdm_fetched_records
            WHERE patient_id = ? AND facility_id = ? ${includeExpired ? '' : `AND (expires_at IS NULL OR expires_at > CURRENT_TIMESTAMP)`}
            ORDER BY id DESC`).all(Number(patientId), this.facilityId());
    }

    /** Sweeps cache rows past retention or under an ended consent: status flips
     * and the decrypted bundle is replaced by a tombstone, so the clinical data
     * is really removed (metadata stays for accountability). */
    expireFetchedRecords() {
        // Pushes handled by an earlier version still hold their copy.
        this.db.prepare(`UPDATE abdm_mailbox SET payload = ''
            WHERE type = 'abdm-data-push' AND status != 'new' AND payload != ''`).run();
        return this.db.prepare(`UPDATE abdm_fetched_records
            SET status = 'expired', bundle_json = '{"expired":true}',
                expires_at = MIN(COALESCE(expires_at, CURRENT_TIMESTAMP), CURRENT_TIMESTAMP)
            WHERE status = 'cached' AND (expires_at <= CURRENT_TIMESTAMP
                OR consent_id IN (SELECT id FROM abdm_consents WHERE status IN ('expired', 'revoked')))`).run();
    }

    /** Explicit patient-initiated wipe of the external-records cache. */
    clearFetchedRecords(patientId: number, actingUserId?: number) {
        const result = this.db.prepare(`DELETE FROM abdm_fetched_records
            WHERE patient_id = ? AND facility_id = ?`).run(Number(patientId), this.facilityId());
        this.logAudit('DELETE', 'abdm_fetched_records', Number(patientId),
            actingUserId, 'HIU external-records cache cleared');
        return result;
    }

    // Atomic Scan & Share check-in: claim the token, match or create the
    // patient, and insert the queue entry in one transaction. Anything that
    // fails rolls everything back, so reception never sees "failed" for a
    // patient that was actually queued, and concurrent accepts cannot create
    // duplicate patients. Incomplete demographics leave the token pending and
    // report the patient id for explicit handling in the chart.
    acceptShareTokenAndCheckIn(tokenId: number, actingUserId?: number) {
        const accept = this.db.transaction(() => {
            const token = this.db.prepare('SELECT * FROM abdm_share_tokens WHERE id = ?').get(Number(tokenId)) as any;
            this.assertSameFacility(token, 'Scan & Share token');
            if (!token || token.status !== 'pending') {
                throw new Error('Token was already handled or has expired.');
            }
            const expired = this.db.prepare(`SELECT 1 FROM abdm_share_tokens
                WHERE id = ? AND expires_at <= CURRENT_TIMESTAMP`).get(token.id) as any;
            if (expired) {
                this.db.prepare(`UPDATE abdm_share_tokens SET status = 'expired' WHERE id = ?`).run(token.id);
                throw new Error('Token has expired. Ask the patient to scan again.');
            }
            const abhaNumber = this.sharedAbhaNumber(token.raw_payload);
            const byNumber = abhaNumber ? this.db.prepare(
                'SELECT * FROM patients WHERE abha_number = ? AND merged_into IS NULL').get(abhaNumber) as any : null;
            let patient = (token.abha_address ? this.findPatientByAbhaAddress(token.abha_address) : null)
                || byNumber;
            if (!patient) {
                const created = this.savePatient({
                    name: token.patient_name,
                    mobile: token.mobile || '',
                    age: token.age ?? null,
                    // Token payloads often lack gender: record an explicit
                    // 'Unknown' (a stated value, never a UI default).
                    gender: token.gender || 'Unknown',
                    abha_address: token.abha_address || null,
                    abha_name: token.abha_name || null
                });
                patient = { id: Number((created as any)?.lastInsertRowid ?? (created as any)?.id) };
                if (!patient.id) throw new Error('Could not create the patient record.');
                patient = this.getPatientById(patient.id);
            }
            if (abhaNumber) this.fillAbhaNumber(Number(patient.id), abhaNumber, actingUserId);
            const complete = !!String(patient.name || '').trim()
                && !!String(patient.mobile || '').trim()
                && !!String(patient.gender || '').trim()
                && ((patient.age != null && Number(patient.age) !== 0) || !!patient.dob);
            if (!complete) {
                return { outcome: 'incomplete', patientId: patient.id, tokenId: token.id };
            }
            const alreadyQueued = this.db.prepare(
                `SELECT id FROM patient_queue WHERE patient_id = ? AND facility_id = ? AND status NOT IN ('completed', 'removed')`
            ).get(patient.id, this.facilityId()) as any;
            if (!alreadyQueued) {
                this.addToQueue(patient.id, 1, actingUserId);
            }
            this.db.prepare(`UPDATE abdm_share_tokens SET status = 'accepted' WHERE id = ?`).run(token.id);
            this.logAudit('UPDATE', 'abdm_share_tokens', token.id, actingUserId,
                `Accepted Scan & Share token #${token.token_no} for ${token.patient_name}`);
            const entry = this.db.prepare(
                `SELECT id FROM patient_queue WHERE patient_id = ? AND facility_id = ? AND status NOT IN ('completed', 'removed') ORDER BY id DESC LIMIT 1`
            ).get(patient.id, this.facilityId()) as any;
            return { outcome: 'checked-in', patientId: patient.id, queueEntryId: entry?.id ?? null, tokenId: token.id };
        });
        return accept.immediate();
    }

    /** The ABHA number in a shared profile; a malformed one never blocks check-in. */
    private sharedAbhaNumber(rawPayload: string | null): string | null {
        try {
            const value = JSON.parse(rawPayload || '{}')?.abhaNumber;
            return value ? validateAbhaNumber(value) : null;
        } catch {
            return null;
        }
    }

    /** Records a shared number on a chart that has none, unless another chart holds it. */
    private fillAbhaNumber(patientId: number, abhaNumber: string, actingUserId?: number) {
        const chart = this.db.prepare('SELECT abha_number FROM patients WHERE id = ?').get(patientId) as any;
        const taken = this.db.prepare('SELECT id FROM patients WHERE abha_number = ? AND id != ?')
            .get(abhaNumber, patientId);
        const registered = this.db.prepare(`SELECT patient_id FROM patient_identifiers
            WHERE system = 'abha-number' AND value = ? AND patient_id != ?`).get(abhaNumber, patientId);
        if (taken || registered || (chart?.abha_number && chart.abha_number !== abhaNumber)) return;
        this.db.prepare('UPDATE patients SET abha_number = ? WHERE id = ?').run(abhaNumber, patientId);
        this.saveIdentifier(patientId, { system: 'abha-number', value: abhaNumber }, actingUserId);
    }

    static readonly PATIENT_GENDERS = ['Male', 'Female', 'Other', 'Unknown'];

    savePatient(patientData: any) {
        // Ensure all fields exist for named parameters
        const defaults = {
            dob: null, dob_estimated: 0, blood_group: null, email: null,
            emergency_contact_name: null, emergency_contact_mobile: null,
            street: null, city: null, state: null, zip_code: null,
            insurance_provider: null, policy_number: null,
            abha_address: null, abha_name: null, abha_number: null,
            address: '', age: 0, gender: '', mobile: '', name: ''
        };

        const patient = { ...defaults, ...patientData };
        patient.dob_estimated = patient.dob_estimated ? 1 : 0;

        // ABHA numbers validate (shape + checksum) and stay unique
        // nationally; blank means "none on file", never stored as ''.
        if (patient.abha_number != null && String(patient.abha_number).trim() !== '') {
            const stored = patient.id
                ? (this.db.prepare('SELECT abha_number FROM patients WHERE id = ?').get(patient.id) as any)?.abha_number
                : null;
            // An unchanged number (possibly linked from ABDM) is not re-judged.
            patient.abha_number = stored && normalizeAbhaNumber(patient.abha_number) === stored
                ? stored : validateAbhaNumber(patient.abha_number);
        } else {
            patient.abha_number = null;
        }

        if (patient.id) {
            // Health ID links live outside demographic edits: an edit form
            // that omits them must not silently unlink the patient. Clearing
            // goes only through linkAbhaAddress.
            if (patient.abha_address == null || patient.abha_address === '') {
                const stored = this.db.prepare(
                    'SELECT abha_address, abha_name, abha_number FROM patients WHERE id = ?').get(patient.id) as any;
                patient.abha_address = stored?.abha_address ?? null;
                if (patient.abha_name == null || patient.abha_name === '') {
                    patient.abha_name = stored?.abha_name ?? null;
                }
            }
            // ABHA number follows the same rule: an edit form that omits
            // it must not silently clear the nationally-unique number.
            if (patientData?.abha_number == null || String(patientData.abha_number).trim() === '') {
                const stored = this.db.prepare(
                    'SELECT abha_number FROM patients WHERE id = ?').get(patient.id) as any;
                patient.abha_number = stored?.abha_number ?? null;
            }
            // Gender is never blanked by an edit: omitted keeps the stored
            // value, an explicit blank is rejected like on registration.
            if (patientData?.gender == null) {
                const stored = this.db.prepare(
                    'SELECT gender FROM patients WHERE id = ?').get(patient.id) as any;
                patient.gender = stored?.gender ?? '';
            }
            if (!DatabaseService.PATIENT_GENDERS.includes(patient.gender)) {
                throw new Error('Gender must be Male, Female, Other, or Unknown.');
            }
            // MRN is immutable: assigned once at registration, never rewritten.
            delete (patient as any).mrn;
            const before = this.db.prepare('SELECT abha_address, abha_number FROM patients WHERE id = ?').get(patient.id) as any;
            const updated = this.db.prepare(`
        UPDATE patients SET
            name = @name,
            mobile = @mobile,
            age = @age,
            gender = @gender,
            address = @address,
            dob = @dob, dob_estimated = @dob_estimated,
            blood_group = @blood_group,
            email = @email,
            emergency_contact_name = @emergency_contact_name,
            emergency_contact_mobile = @emergency_contact_mobile,
            street = @street,
            city = @city,
            state = @state,
            zip_code = @zip_code,
            insurance_provider = @insurance_provider,
            policy_number = @policy_number,
            abha_address = @abha_address, abha_name = @abha_name, abha_number = @abha_number
        WHERE id = @id
            `).run(patient);
            this.syncHealthIds(Number(patient.id), before);
            return updated;
        } else {
            if (!patient.uuid) {
                patient.uuid = crypto.randomUUID();
            }
            if (!DatabaseService.PATIENT_GENDERS.includes(patient.gender)) {
                throw new Error('Gender must be Male, Female, Other, or Unknown.');
            }
            if (patient.mrn != null && String(patient.mrn).trim() !== '') {
                // Custom MRNs must look like MRNs (clinic prefix + digits);
                // anything else is a typo the uniqueness check would bless.
                if (!/^[A-Za-z0-9]+-\d{4,}$/.test(String(patient.mrn).trim())) {
                    throw new Error('MRN must look like ND-100001 (prefix, hyphen, digits).');
                }
                const taken = this.db.prepare('SELECT id FROM patients WHERE mrn = ?')
                    .get(String(patient.mrn).trim()) as any;
                if (taken) throw new Error('MRN is already registered.');
                patient.mrn = String(patient.mrn).trim();
            }
            // Insert and MRN assignment stay nesting-safe on purpose (no
            // transaction wrapper: savePatient also runs inside the
            // share-token check-in and demo-seed transactions, and
            // better-sqlite3 refuses nested transactions). A colliding
            // hand-picked MRN removes the just-inserted row, and the
            // launch-time repairMissingMrns covers the crash window — so a
            // failed assignment never leaves a chart without an MRN.
            const created = this.insertPatientRow(patient);
            if (!patient.mrn) {
                // Immutable clinic MRN from the rowid: collision-free by
                // construction, never rewritten afterwards. Width grows
                // past six digits instead of wrapping (no slice truncation).
                const prefix = String(this.getSettings()?.mrn_prefix || 'ND').trim() || 'ND';
                const mrn = `${prefix}-${String(100000 + Number(created.lastInsertRowid)).padStart(6, '0')}`;
                try {
                    this.db.prepare('UPDATE patients SET mrn = ? WHERE id = ?')
                        .run(mrn, created.lastInsertRowid);
                } catch (e: any) {
                    try {
                        this.db.prepare('DELETE FROM patients WHERE id = ?')
                            .run(created.lastInsertRowid);
                    } catch { /* best-effort cleanup */ }
                    if (/UNIQUE constraint failed: patients\.mrn/.test(String(e?.message || ''))) {
                        throw new Error('MRN is already registered.');
                    }
                    throw e;
                }
            }
            this.syncHealthIds(Number(created.lastInsertRowid));
            return created;
        }
    }

    // Delete Patient (and their visits)
    deletePatient(id: number) {
        const remove = this.db.transaction(() => {
            const active = this.db.prepare("SELECT id FROM visits WHERE patient_id = ? AND status = 'in-progress'").get(id);
            if (active) throw new Error('Cannot delete a patient with an active encounter');
            this.deletePrescriptionRows('SELECT id FROM visits WHERE patient_id = ?', id);
            this.db.prepare('DELETE FROM visits WHERE patient_id = ?').run(id);
            return this.db.prepare('DELETE FROM patients WHERE id = ?').run(id);
        });
        return remove();
    }

    // ------------------------------------------------------------------
    // Billing ledger: immutable invoices, append-only payments.
    // ------------------------------------------------------------------
    static readonly PAYMENT_METHODS = ['cash', 'upi', 'card'];
    static readonly CONSULTATION_FEE_LINE = 'Consultation fee';
    static readonly INVOICE_STATUSES = ['unpaid', 'partial', 'paid', 'voided', 'refunded'];

    private static readonly DOCUMENT_PREFIXES: Record<DocumentKind, string> = {
        invoice: 'INV', receipt: 'RCP', refund: 'RFD'
    };

    private nextToken(facilityId: number, tokenDate: string): number {
        const highest = 'SELECT COALESCE(MAX(token_no), ?) AS n FROM patient_queue WHERE facility_id = ? AND token_date = ?';
        if (!this.series) {
            return Number((this.db.prepare(highest).get(0, facilityId, tokenDate) as any)?.n || 0) + 1;
        }
        const from = this.series.apart ? this.series.device * TOKEN_BAND : 0;
        const row = this.db.prepare(`${highest} AND token_no > ? AND token_no < ?`)
            .get(from, facilityId, tokenDate, from, from + TOKEN_BAND) as any;
        const next = Number(row.n) + 1;
        // Beyond its thousand it would run into the next device's numbers.
        if (next >= from + TOKEN_BAND) throw new Error('This device has no queue numbers left for today. Use another device.');
        return next;
    }

    /**
     * Next invoice, receipt or refund number for a facility (#213), from the
     * facility_sequences counter. Call it inside the transaction that inserts
     * the row: a rolled-back insert rolls the counter back too, so a series
     * never skips or repeats a number.
     *
     * The main facility keeps its original series (`INV-100042`, refunds on
     * the receipt series), so numbering already printed on bills continues.
     * Every other facility numbers per year: `{code}-INV-{year}-000001`.
     */
    private nextDocumentNumber(facilityId: number, kind: DocumentKind): string {
        if (this.series?.apart) return this.nextDeviceNumber(facilityId, kind, this.series.device);
        if (facilityId === DEFAULT_FACILITY_ID) {
            const legacyKind = kind === 'refund' ? 'receipt' : kind;
            const prefix = `${DatabaseService.DOCUMENT_PREFIXES[legacyKind]}-`;
            const next = this.bumpSequence(facilityId, legacyKind, '', prefix, LEGACY_NUMBER_BASE);
            return `${prefix}${String(LEGACY_NUMBER_BASE + next).padStart(6, '0')}`;
        }
        const facility = this.db.prepare('SELECT code FROM facilities WHERE id = ?').get(facilityId) as any;
        if (!facility?.code) throw new Error(`Facility #${facilityId} not found.`);
        const year = String(new Date().getFullYear());
        const prefix = `${String(facility.code).toUpperCase()}-${DatabaseService.DOCUMENT_PREFIXES[kind]}-${year}-`;
        const next = this.bumpSequence(facilityId, kind, year, prefix, 0);
        return `${prefix}${String(next).padStart(6, '0')}`;
    }

    /** `INV-D2-000001`, or with the facility's code and the year. */
    private nextDeviceNumber(facilityId: number, kind: DocumentKind, device: number): string {
        const word = DatabaseService.DOCUMENT_PREFIXES[kind];
        let prefix = `${word}-D${device}-`;
        let period = `D${device}`;
        if (facilityId !== DEFAULT_FACILITY_ID) {
            const facility = this.db.prepare('SELECT code FROM facilities WHERE id = ?').get(facilityId) as any;
            if (!facility?.code) throw new Error(`Facility #${facilityId} not found.`);
            const year = String(new Date().getFullYear());
            prefix = `${String(facility.code).toUpperCase()}-${word}-${year}-D${device}-`;
            period = `${year}-D${device}`;
        }
        const next = this.bumpSequence(facilityId, kind, period, prefix, 0);
        return `${prefix}${String(next).padStart(6, '0')}`;
    }

    /**
     * Increments one counter and returns the new value. A counter seen for
     * the first time starts from the highest number already issued with its
     * prefix, so numbers written before the counter existed are never reused.
     */
    private bumpSequence(facilityId: number, kind: DocumentKind, period: string, prefix: string, base: number): number {
        const known = this.db.prepare(`SELECT 1 FROM facility_sequences
            WHERE facility_id = ? AND kind = ? AND period = ?`).get(facilityId, kind, period);
        if (!known) {
            const tail = prefix.length + 1;
            const seed = this.db.prepare(kind === 'invoice' ? SEED_INVOICE_SQL : SEED_RECEIPT_SQL)
                .get({ tail, width: prefix.length, prefix }) as any;
            this.db.prepare('INSERT INTO facility_sequences (facility_id, kind, period, last_no) VALUES (?, ?, ?, ?)')
                .run(facilityId, kind, period, Math.max(0, Number(seed?.top || 0) - base));
        }
        const row = this.db.prepare(`UPDATE facility_sequences SET last_no = last_no + 1
            WHERE facility_id = ? AND kind = ? AND period = ? RETURNING last_no`)
            .get(facilityId, kind, period) as any;
        return Number(row.last_no);
    }

    invoiceBalance(invoiceId: number): { total: number; paid: number; due: number } {
        const invoice = this.db.prepare('SELECT total FROM invoices WHERE id = ?').get(Number(invoiceId)) as any;
        if (!invoice) throw new Error(`Invoice #${invoiceId} not found.`);
        const paid = Number((this.db.prepare(`SELECT COALESCE(SUM(
            CASE WHEN kind = 'payment' THEN amount WHEN kind = 'reversal' THEN -amount ELSE 0 END), 0) as paid
            FROM payments WHERE invoice_id = ?`).get(Number(invoiceId)) as any)?.paid || 0);
        return {
            total: Number(invoice.total || 0),
            paid: Math.round(paid * 100) / 100,
            due: Math.round((Number(invoice.total || 0) - paid) * 100) / 100
        };
    }

    private invoiceStatusFor(balance: { total: number; paid: number; due: number }): string {
        if (balance.paid <= 0) return 'unpaid';
        if (balance.due <= 0) return 'paid';
        return 'partial';
    }

    getInvoice(invoiceId: number) {
        const invoice = this.db.prepare('SELECT * FROM invoices WHERE id = ?').get(Number(invoiceId)) as any;
        if (!invoice) throw new Error(`Invoice #${invoiceId} not found.`);
        this.assertSameFacility(invoice, 'Invoice');
        const items = this.db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ? ORDER BY id ASC')
            .all(Number(invoiceId));
        const payments = this.db.prepare('SELECT * FROM payments WHERE invoice_id = ? ORDER BY id ASC')
            .all(Number(invoiceId));
        return { ...invoice, items, payments, balance: this.invoiceBalance(Number(invoiceId)) };
    }

    getVisitInvoices(visitId: number) {
        const invoices = this.db.prepare('SELECT * FROM invoices WHERE visit_id = ? AND facility_id = ? ORDER BY id ASC')
            .all(Number(visitId), this.facilityId()) as any[];
        return invoices.map((invoice: any) => ({
            ...invoice,
            balance: this.invoiceBalance(Number(invoice.id))
        }));
    }

    /**
     * Daily close: money movement grouped by method/kind for one calendar
     * day in the clinic's local timezone (SQLite stores UTC; the localtime
     * shift keeps near-midnight payments on the right clinic day).
     * Derived purely from the ledger, so totals always reconcile.
     */
    /**
     * Practice report for a clinic-local date range (inclusive, at most 366
     * days): visits, new vs returning patients, per-day and per-doctor
     * counts, top diagnoses, and collections net of reversals.
     */
    getPracticeReport(fromInput: string, toInput: string) {
        const parse = (value: unknown, label: string) => {
            const raw = String(value || '').slice(0, 10);
            const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
            const d = m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : null;
            if (!m || !d || d.getUTCDate() !== Number(m[3]) || d.getUTCMonth() !== Number(m[2]) - 1) {
                throw new Error(`${label} must be a real date (YYYY-MM-DD).`);
            }
            return { raw, time: d.getTime() };
        };
        const from = parse(fromInput, 'From date');
        const to = parse(toInput, 'To date');
        if (to.time < from.time) throw new Error('The To date is before the From date.');
        if ((to.time - from.time) / 86400000 > 366) throw new Error('Pick a range of at most one year.');
        const facilityId = this.facilityId();
        const inRange = "date(v.date, 'localtime') BETWEEN @from AND @to AND v.status = 'finished' AND v.facility_id = @facilityId";
        const params = { from: from.raw, to: to.raw, facilityId };

        const totals = this.db.prepare(`SELECT COUNT(*) AS visits, COUNT(DISTINCT v.patient_id) AS patients
            FROM visits v WHERE ${inRange}`).get(params) as any;
        const newPatients = this.db.prepare(`SELECT COUNT(*) AS count FROM (
                SELECT v.patient_id FROM visits v
                WHERE v.status = 'finished' AND v.facility_id = @facilityId
                GROUP BY v.patient_id
                HAVING date(MIN(v.date), 'localtime') BETWEEN @from AND @to
            )`).get(params) as any;
        const byDay = this.db.prepare(`SELECT date(v.date, 'localtime') AS day, COUNT(*) AS visits
            FROM visits v WHERE ${inRange} GROUP BY day ORDER BY day`).all(params) as any[];
        const byDoctor = this.db.prepare(`SELECT COALESCE(u.name, 'Unassigned') AS doctor, COUNT(*) AS visits
            FROM visits v LEFT JOIN users u ON u.id = v.doctor_id
            WHERE ${inRange} GROUP BY v.doctor_id ORDER BY visits DESC, doctor`).all(params) as any[];
        const topDiagnoses = this.db.prepare(`SELECT MIN(TRIM(v.diagnosis)) AS diagnosis, COUNT(*) AS visits
            FROM visits v WHERE ${inRange} AND TRIM(COALESCE(v.diagnosis, '')) != ''
            GROUP BY LOWER(TRIM(v.diagnosis)) ORDER BY visits DESC, diagnosis LIMIT 10`).all(params) as any[];
        const payments = this.db.prepare(`SELECT method, kind, COALESCE(SUM(amount), 0) AS total
            FROM payments WHERE date(created_at, 'localtime') BETWEEN @from AND @to AND facility_id = @facilityId
            GROUP BY method, kind`).all(params) as any[];
        const billed = this.db.prepare(`SELECT COALESCE(SUM(total), 0) AS total, COUNT(*) AS count
            FROM invoices WHERE date(created_at, 'localtime') BETWEEN @from AND @to AND facility_id = @facilityId
              AND status != 'voided'`).get(params) as any;

        const round = (n: number) => Math.round(n * 100) / 100;
        const nets: Record<string, number> = {};
        for (const row of payments) {
            const signed = Number(row.total || 0) * (row.kind === 'reversal' ? -1 : 1);
            nets[row.method] = round((nets[row.method] || 0) + signed);
        }
        const collected = round(Object.values(nets).reduce((sum, n) => sum + n, 0));
        const visits = Number(totals?.visits || 0);
        const patients = Number(totals?.patients || 0);
        const fresh = Number(newPatients?.count || 0);
        return {
            from: from.raw, to: to.raw,
            visits, patients, newPatients: fresh, returningPatients: Math.max(0, patients - fresh),
            byDay, byDoctor, topDiagnoses,
            collections: { byMethod: nets, collected, billed: round(Number(billed?.total || 0)), invoices: Number(billed?.count || 0) }
        };
    }

    private calendarDay(date: string): string {
        const raw = String(date || '').slice(0, 10);
        const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
        if (!parts) throw new Error('Date must be YYYY-MM-DD.');
        const check = new Date(Date.UTC(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3])));
        if (check.getUTCFullYear() !== Number(parts[1]) || check.getUTCMonth() !== Number(parts[2]) - 1
            || check.getUTCDate() !== Number(parts[3])) {
            throw new Error('Date must be a real calendar day.');
        }
        return raw;
    }

    getDailyClose(date: string) {
        const day = this.calendarDay(date);
        const facilityId = this.facilityId();
        const byMethod = this.db.prepare(`SELECT method, kind,
                COUNT(*) as count, COALESCE(SUM(amount), 0) as total
            FROM payments WHERE date(created_at, 'localtime') = ? AND facility_id = ?
            GROUP BY method, kind`).all(day, facilityId) as any[];
        const invoices = this.db.prepare(`SELECT status, COUNT(*) as count,
                COALESCE(SUM(total), 0) as total
            FROM invoices WHERE date(created_at, 'localtime') = ? AND facility_id = ? GROUP BY status`).all(day, facilityId) as any[];
        const review = this.db.prepare(`SELECT p.id, p.receipt_no, p.kind, p.amount, p.method,
                p.reference, p.reason, p.invoice_id, i.number as invoice_number, i.visit_id
            FROM payments p LEFT JOIN invoices i ON i.id = p.invoice_id
            WHERE date(p.created_at, 'localtime') = ? AND p.facility_id = ?
              AND (p.kind = 'reversal' OR (p.method != 'cash' AND (p.reference IS NULL OR p.reference = '')))
            ORDER BY p.id ASC`).all(day, facilityId) as any[];
        const nets: Record<string, number> = {};
        for (const row of byMethod) {
            const signed = Number(row.total || 0) * (row.kind === 'reversal' ? -1 : 1);
            nets[row.method] = Math.round(((nets[row.method] || 0) + signed) * 100) / 100;
        }
        const collected = Math.round(Object.values(nets).reduce((s, n) => s + n, 0) * 100) / 100;
        return { date: day, byMethod, nets, collected, invoices, review };
    }

    /** The doctor's fee for this visit, or the clinic's consultation fee when none was entered. */
    private suggestedFee(visitFee: unknown): number {
        const fee = Number(visitFee || 0);
        return fee > 0 ? fee : Number((this.getSettings() as any)?.consultation_fee || 0);
    }

    private consultationFeeCharged(visitId: number): boolean {
        return !!this.db.prepare(`SELECT 1 FROM invoice_items i
            JOIN invoices v ON v.id = i.invoice_id
            WHERE v.visit_id = ? AND v.status != 'voided' AND i.description = ? LIMIT 1`)
            .get(visitId, DatabaseService.CONSULTATION_FEE_LINE);
    }

    /**
     * What the desk needs to bill finished visits: who, when, the fee and the
     * invoices. No diagnosis, notes or medicines. Ask for one visit, a set of
     * visits, or every visit of one clinic-local day. A visit later marked
     * entered-in-error stays listed while it has invoices, so money taken on it
     * can still be given back.
     */
    getBillingVisits(filter: { visitId?: number; visitIds?: number[]; date?: string }) {
        let where: string;
        let params: (string | number)[];
        if (filter?.date != null) {
            where = "date(v.date, 'localtime') = ?";
            params = [this.calendarDay(filter.date)];
        } else {
            const asked = filter?.visitIds ?? [filter?.visitId];
            const ids = asked.map(Number).filter((id) => Number.isInteger(id) && id > 0);
            if (ids.length !== asked.length || ids.length > 500) throw new Error('visitId is required.');
            if (ids.length === 0) return [];
            where = `v.id IN (${ids.map(() => '?').join(', ')})`;
            params = ids;
        }
        const rows = this.db.prepare(`
            SELECT v.id AS visit_id, v.date, v.status, v.amount_paid, p.id AS patient_id, p.name AS patient_name,
                   p.age, p.gender, p.mrn, p.mobile, u.name AS doctor_name, u.license_number AS doctor_registration,
                   f.name AS clinic_name, f.address AS clinic_address, f.phone AS clinic_phone
            FROM visits v
            LEFT JOIN facilities f ON f.id = v.facility_id
            JOIN patients p ON p.id = v.patient_id
            LEFT JOIN users u ON u.id = v.doctor_id
            WHERE ${where} AND v.facility_id = ?
              AND (v.status = 'finished' OR (v.status = 'entered-in-error'
                   AND EXISTS (SELECT 1 FROM invoices i WHERE i.visit_id = v.id)))
            ORDER BY v.date, v.id
        `).all(...params, this.facilityId()) as any[];
        return rows.map(({ amount_paid, status, ...row }) => ({
            ...row,
            entered_in_error: status === 'entered-in-error',
            suggested_fee: this.suggestedFee(amount_paid),
            fee_charged: this.consultationFeeCharged(row.visit_id),
            invoices: this.getVisitInvoices(row.visit_id).map((invoice: any) => this.getInvoice(invoice.id))
        }));
    }

    /**
     * Creates an invoice for a visit: a consultation-fee line (the amount the
     * caller confirms, else the suggested fee; may be zero; charged once per
     * visit, and again only if the invoice carrying it was voided) plus
     * caller-supplied lines. Totals derive from lines; they are never accepted
     * from the caller.
     */
    createInvoice(input: {
        visitId: number; items?: { description: string; quantity?: number; rate?: number }[];
        discount?: number; tax?: number; consultationFee?: number;
    }, actingUserId?: number) {
        const visitId = Number(input?.visitId);
        if (!Number.isInteger(visitId) || visitId <= 0) throw new Error('visitId is required.');
        const visit = this.db.prepare('SELECT id, patient_id, status, facility_id, amount_paid FROM visits WHERE id = ?')
            .get(visitId) as any;
        if (!visit) throw new Error(`Visit #${visitId} not found.`);
        this.assertSameFacility(visit, 'Visit');
        if (visit.status === 'in-progress') throw new Error('Finish the encounter before billing it.');
        const lines = [...(input?.items || [])];
        const fee = input?.consultationFee != null ? Number(input.consultationFee) : this.suggestedFee(visit.amount_paid);
        if (!Number.isFinite(fee) || fee < 0) throw new Error('Consultation fee must be a number of zero or more.');
        if (fee > 0 && !this.consultationFeeCharged(visitId)) {
            lines.unshift({ description: DatabaseService.CONSULTATION_FEE_LINE, quantity: 1, rate: fee });
        }
        if (lines.length === 0) {
            // Another desk billed the fee first: say so, not that a line is missing.
            throw new Error(input?.consultationFee != null && fee > 0
                ? 'The consultation fee is already on an invoice for this visit.'
                : 'At least one charge line is required.');
        }
        const normalized = lines.map((line, index) => {
            const description = String(line?.description || '').trim();
            if (!description) throw new Error(`Charge line ${index + 1} needs a description.`);
            const quantity = Number(line?.quantity ?? 1);
            const rate = Number(line?.rate ?? 0);
            if (!Number.isFinite(quantity) || quantity <= 0) throw new Error(`Charge line ${index + 1} needs a positive quantity.`);
            if (!Number.isFinite(rate) || rate < 0) throw new Error(`Charge line ${index + 1} needs a non-negative rate.`);
            return { description, quantity, rate, amount: Math.round(quantity * rate * 100) / 100 };
        });
        const discount = Number(input?.discount ?? 0);
        const tax = Number(input?.tax ?? 0);
        if (!Number.isFinite(discount) || discount < 0) throw new Error('Discount must be a number of zero or more.');
        if (!Number.isFinite(tax) || tax < 0) throw new Error('Tax must be a number of zero or more.');
        const subtotal = Math.round(normalized.reduce((sum, line) => sum + line.amount, 0) * 100) / 100;
        const total = Math.round((subtotal - discount + tax) * 100) / 100;
        if (total < 0) throw new Error('Invoice total cannot be negative.');
        const facilityId = Number(visit.facility_id ?? DEFAULT_FACILITY_ID);
        const create = this.db.transaction(() => {
            const number = this.nextDocumentNumber(facilityId, 'invoice');
            const header = this.db.prepare(`INSERT INTO invoices
                (number, visit_id, patient_id, status, subtotal, discount, tax, total, created_by, facility_id)
                VALUES (?, ?, ?, 'unpaid', ?, ?, ?, ?, ?, ?)`)
                .run(number, visitId, visit.patient_id, subtotal, discount, tax, total, actingUserId ?? null,
                    facilityId) as any;
            const invoiceId = Number(header.lastInsertRowid);
            const addItem = this.db.prepare(`INSERT INTO invoice_items
                (invoice_id, description, quantity, rate, amount) VALUES (?, ?, ?, ?, ?)`);
            for (const line of normalized) addItem.run(invoiceId, line.description, line.quantity, line.rate, line.amount);
            return { invoiceId, number };
        });
        const { invoiceId, number } = create();
        this.logAudit('CREATE', 'invoices', invoiceId, actingUserId,
            `Created invoice ${number} for visit #${visitId} (total ${total})`);
        return this.getInvoice(invoiceId);
    }

    /**
     * Records a payment as an append-only row; the duplicate-submit key
     * (client_key) makes renderer retries safe. Status recomputes from the
     * ledger, and overpayment is refused.
     */
    recordPayment(input: {
        invoiceId: number; amount: number; method?: string; reference?: string; clientKey?: string;
        expectedDue?: number;
    }, actingUserId?: number) {
        const invoiceId = Number(input?.invoiceId);
        const invoice = this.db.prepare('SELECT id, status, number, facility_id FROM invoices WHERE id = ?')
            .get(invoiceId) as any;
        if (!invoice) throw new Error(`Invoice #${invoiceId} not found.`);
        this.assertSameFacility(invoice, 'Invoice');
        if (invoice.status === 'voided') throw new Error('Voided invoices cannot take payments.');
        const amount = Math.round(Number(input?.amount || 0) * 100) / 100;
        if (!Number.isFinite(amount) || amount <= 0) throw new Error('Payment amount must be positive.');
        const method = String(input?.method || 'cash').toLowerCase();
        if (!DatabaseService.PAYMENT_METHODS.includes(method)) {
            throw new Error(`Method must be one of: ${DatabaseService.PAYMENT_METHODS.join(', ')}.`);
        }
        const clientKey = input?.clientKey != null ? String(input.clientKey).trim() : '';
        const record = this.db.transaction(() => {
            if (clientKey) {
                const existing = this.db.prepare('SELECT id, invoice_id FROM payments WHERE client_key = ?')
                    .get(clientKey) as any;
                if (existing && Number(existing.invoice_id) === invoiceId) {
                    return { id: Number(existing.id), duplicate: true };
                }
                if (existing) {
                    throw new Error('Duplicate submit key was already used on another invoice.');
                }
            }
            const live = this.db.prepare('SELECT id, status FROM invoices WHERE id = ?')
                .get(invoiceId) as any;
            if (!live) throw new Error(`Invoice #${invoiceId} not found.`);
            if (live.status === 'voided') throw new Error('Voided invoices cannot take payments.');
            const balance = this.invoiceBalance(invoiceId);
            // Two desks on one invoice: the second is told, not charged twice.
            if (input?.expectedDue != null && Math.abs(balance.due - Number(input.expectedDue)) > 0.009) {
                throw new Error(`This invoice changed since it was opened. ${balance.due} is due now.`);
            }
            if (amount > balance.due + 0.009) {
                throw new Error(`Payment exceeds the amount due (${balance.due}).`);
            }
            const facilityId = Number(invoice.facility_id ?? DEFAULT_FACILITY_ID);
            const row = this.db.prepare(`INSERT INTO payments
                (invoice_id, kind, amount, method, reference, client_key, received_by, facility_id, receipt_no)
                VALUES (?, 'payment', ?, ?, ?, ?, ?, ?, ?)`)
                .run(invoiceId, amount, method,
                    input?.reference != null ? String(input.reference).trim() || null : null,
                    clientKey || null, actingUserId ?? null, facilityId,
                    this.nextDocumentNumber(facilityId, 'receipt')) as any;
            const paymentId = Number(row.lastInsertRowid);
            const next = this.invoiceBalance(invoiceId);
            this.db.prepare('UPDATE invoices SET status = ? WHERE id = ?')
                .run(this.invoiceStatusFor(next), invoiceId);
            return { id: paymentId, duplicate: false };
        });
        const saved = record();
        const payment = this.db.prepare('SELECT * FROM payments WHERE id = ?').get(saved.id) as any;
        if (!saved.duplicate) {
            this.logAudit('PAY', 'payments', saved.id, actingUserId,
                `Received ${amount} (${method}) on ${invoice.number} as ${payment.receipt_no}`);
        }
        return { ...payment, duplicate: saved.duplicate };
    }

    /**
     * Refunds as a reversal row linked to the original payment: the original
     * is untouched, the ledger nets out, and status recomputes. Partial and
     * full refunds both supported; over-refund refused.
     */
    refundPayment(input: { paymentId: number; amount?: number; reason: string }, actingUserId?: number) {
        const paymentId = Number(input?.paymentId);
        const reason = String(input?.reason || '').trim();
        if (!reason) throw new Error('A reason is required for refunds.');
        // Read and write inside one transaction: the refundable check cannot
        // go stale between concurrent refunds.
        const record = this.db.transaction(() => {
            const original = this.db.prepare('SELECT * FROM payments WHERE id = ?').get(paymentId) as any;
            if (!original) throw new Error(`Payment #${paymentId} not found.`);
            if (original.kind !== 'payment') throw new Error('Only payments can be refunded, not reversals.');
            const invoice = this.db.prepare('SELECT id, status, facility_id FROM invoices WHERE id = ?')
                .get(original.invoice_id) as any;
            if (!invoice) throw new Error(`Invoice #${original.invoice_id} not found.`);
            this.assertSameFacility(invoice, 'Invoice');
            if (invoice.status === 'voided') throw new Error('Voided invoices cannot be refunded.');
            const already = Number((this.db.prepare(`SELECT COALESCE(SUM(amount), 0) as refunded
                FROM payments WHERE reversal_of = ?`).get(paymentId) as any)?.refunded || 0);
            const maxRefundable = Math.round((Number(original.amount) - already) * 100) / 100;
            const amount = input?.amount == null
                ? maxRefundable
                : Math.round(Number(input.amount) * 100) / 100;
            if (!Number.isFinite(amount) || amount <= 0) throw new Error('Refund amount must be positive.');
            if (amount > maxRefundable + 0.009) {
                throw new Error(`Refund exceeds the refundable amount (${maxRefundable}).`);
            }
            const facilityId = Number(invoice.facility_id ?? DEFAULT_FACILITY_ID);
            const row = this.db.prepare(`INSERT INTO payments
                (invoice_id, kind, amount, method, reference, reason, reversal_of, received_by, facility_id, receipt_no)
                VALUES (?, 'reversal', ?, ?, ?, ?, ?, ?, ?, ?)`)
                .run(original.invoice_id, amount, original.method, original.reference,
                    reason, paymentId, actingUserId ?? null, facilityId,
                    this.nextDocumentNumber(facilityId, 'refund')) as any;
            const reversalId = Number(row.lastInsertRowid);
            const next = this.invoiceBalance(original.invoice_id);
            const prior = this.db.prepare('SELECT status FROM invoices WHERE id = ?')
                .get(original.invoice_id) as any;
            const status = next.paid <= 0 && prior?.status !== 'voided' ? 'refunded' : this.invoiceStatusFor(next);
            this.db.prepare('UPDATE invoices SET status = ? WHERE id = ?')
                .run(status, original.invoice_id);
            return { reversalId, amount };
        });
        const { reversalId, amount: refunded } = record();
        this.logAudit('REFUND', 'payments', reversalId, actingUserId,
            `Refunded ${refunded} of payment #${paymentId}: ${reason}`);
        return this.db.prepare('SELECT * FROM payments WHERE id = ?').get(reversalId);
    }

    /**
     * Voids an invoice with a mandatory reason. Blocked while unreversed
     * payments exist — reverse or refund them first.
     */
    voidInvoice(invoiceId: number, reason: string, actingUserId?: number) {
        const id = Number(invoiceId);
        const clean = String(reason || '').trim();
        if (!clean) throw new Error('A reason is required for voiding.');
        // Check and state change atomically: a payment racing the void is
        // either inside (blocked) or outside (guarded by the ledger math).
        const apply = this.db.transaction(() => {
            const invoice = this.db.prepare('SELECT id, status, number, facility_id FROM invoices WHERE id = ?')
                .get(id) as any;
            if (!invoice) throw new Error(`Invoice #${id} not found.`);
            this.assertSameFacility(invoice, 'Invoice');
            if (invoice.status === 'voided') throw new Error('Invoice is already voided.');
            const outstanding = Number((this.db.prepare(`SELECT COALESCE(SUM(
                CASE WHEN kind = 'payment' THEN amount WHEN kind = 'reversal' THEN -amount ELSE 0 END), 0) as paid
                FROM payments WHERE invoice_id = ?`).get(id) as any)?.paid || 0);
            if (Math.abs(outstanding) > 0.009) {
                throw new Error('Reverse or refund all payments before voiding.');
            }
            this.db.prepare(`UPDATE invoices SET status = 'voided', void_reason = ? WHERE id = ?`)
                .run(clean, id);
            return invoice.number;
        });
        const number = apply();
        this.logAudit('VOID', 'invoices', id, actingUserId, `Voided ${number}: ${clean}`);
        return this.getInvoice(id);
    }

    // Visits
    getVisits(patientId: number) {
        // Updated to include vitals using a simple strategy: Fetch visits, then for each, try to get vitals?
        // OR better: LEFT JOIN vitals on visit_id.
        // NOTE: if multiple vitals exist for a visit (unlikely in current app flow, but possible), this might duplicate rows.
        // Current flow: 1 Visit = 1 Vital entry (usually).

        const visits = this.db.prepare(`
            SELECT 
                v.*, 
                d.name as doctor_name,
                vit.id as vital_id,
                vit.systolic_bp,
                vit.diastolic_bp,
                vit.pulse,
                vit.temperature,
                vit.weight,
                vit.height,
                vit.bmi,
                vit.spo2,
                vit.respiratory_rate,
                vit.effective_time as vital_effective_time,
                vit.recorded_at as vital_recorded_at,
                vit.status as vital_status,
                vit.units_json as vital_units_json,
                vit.performer_id as vital_performer_id,
                vit.replaces_id as vital_replaces_id,
                vit.amendment_reason as vital_amendment_reason,
                perf.name as vital_performer_name,
                fac.name as facility_name,
                fac.code as facility_code
            FROM visits v 
            LEFT JOIN users d ON v.doctor_id = d.id 
            LEFT JOIN facilities fac ON fac.id = v.facility_id
            LEFT JOIN vitals vit ON vit.id = (
                SELECT v2.id FROM vitals v2 
                WHERE (v2.visit_id = v.id OR (v.queue_entry_id IS NOT NULL AND v2.queue_entry_id = v.queue_entry_id))
                  AND v2.status != 'entered-in-error'
                ORDER BY v2.recorded_at DESC, v2.id DESC 
                LIMIT 1
            )
            LEFT JOIN users perf ON perf.id = vit.performer_id
            WHERE v.patient_id = ? AND v.status = 'finished'
            ORDER BY v.date DESC, v.id DESC
        `).all(patientId);

        return visits.map((v: any) => ({
            ...v,
            prescription: v.prescription_json ? JSON.parse(v.prescription_json) : [],
            vitals: v.vital_id ? {
                id: v.vital_id,
                visit_id: v.id,
                patient_id: v.patient_id,
                systolic_bp: v.systolic_bp,
                diastolic_bp: v.diastolic_bp,
                pulse: v.pulse,
                temperature: v.temperature,
                weight: v.weight,
                height: v.height,
                bmi: v.bmi,
                spo2: v.spo2,
                respiratory_rate: v.respiratory_rate,
                effective_time: v.vital_effective_time,
                recorded_at: v.vital_recorded_at,
                status: v.vital_status,
                performer_id: v.vital_performer_id,
                performer_name: v.vital_performer_name,
                replaces_id: v.vital_replaces_id,
                amendment_reason: v.vital_amendment_reason,
                units: this.safeParseJson(v.vital_units_json, DEFAULT_VITAL_UNITS)
            } : null
        }));
    }

    /**
     * Finished visits, newest first: at most `limit` of them (-1 for all), each
     * row carrying `total_count` of those that match. The filter runs here, so
     * a search reaches visits older than the page.
     */
    getAllVisits(limit: number = 50, filter?: { query?: string; date?: string }) {
        let where = '';
        const params: (string | number)[] = [this.facilityId()];
        const term = String(filter?.query || '').trim();
        if (term) {
            const like = `%${term.replace(/[\\%_]/g, '\\$&')}%`;
            where += ` AND (p.name LIKE ? ESCAPE '\\' OR v.diagnosis LIKE ? ESCAPE '\\'
                OR d.name LIKE ? ESCAPE '\\' OR v.symptoms LIKE ? ESCAPE '\\')`;
            params.push(like, like, like, like);
        }
        if (filter?.date != null) {
            where += " AND date(v.date, 'localtime') = ?";
            params.push(this.calendarDay(filter.date));
        }
        const visits = this.db.prepare(`
            SELECT v.*, p.name as patient_name, d.name as doctor_name, COUNT(*) OVER () AS total_count
            FROM visits v 
            JOIN patients p ON v.patient_id = p.id
            LEFT JOIN users d ON v.doctor_id = d.id 
            WHERE v.status = 'finished' AND v.facility_id = ?${where}
            ORDER BY v.date DESC, v.id DESC
            LIMIT ?
        `).all(...params, limit);
        return visits.map((v: any) => ({
            ...v,
            prescription: v.prescription_json ? JSON.parse(v.prescription_json) : []
        }));
    }

    deleteVisit(id: number) {
        const existing = this.db.prepare('SELECT status, facility_id FROM visits WHERE id = ?').get(id);
        this.assertSameFacility(existing, 'Visit');
        if (existing?.status === 'in-progress') throw new Error('Active encounters cannot be deleted');
        const remove = this.db.transaction(() => {
            this.deletePrescriptionRows('SELECT ?', id);
            return this.db.prepare('DELETE FROM visits WHERE id = ?').run(id);
        });
        return remove();
    }

    /** Hard deletes take their orders along (foreign keys are off in the app). */
    private deletePrescriptionRows(visitIdsSql: string, param: number) {
        const orders = `SELECT id FROM prescriptions WHERE visit_id IN (${visitIdsSql})`;
        this.db.prepare(`DELETE FROM prescription_prints WHERE prescription_id IN (${orders})`).run(param);
        this.db.prepare(`DELETE FROM prescription_items WHERE prescription_id IN (${orders})`).run(param);
        this.db.prepare(`UPDATE prescriptions SET replaces_id = NULL WHERE visit_id IN (${visitIdsSql})`).run(param);
        this.db.prepare(`DELETE FROM prescriptions WHERE visit_id IN (${visitIdsSql})`).run(param);
    }

    // ------------------------------------------------------------------
    // Record lifecycle: archive, entered-in-error, purge (issue #14).
    // Rows stay for history, audit, and merges; only purgeUser removes.
    // ------------------------------------------------------------------
    archivePatient(id: number, reason: string, actingUserId?: number) {
        const clean = String(reason || '').trim();
        if (!clean) throw new Error('A reason is required for archiving.');
        const patient = this.db.prepare('SELECT id, name FROM patients WHERE id = ?').get(Number(id)) as any;
        if (!patient) throw new Error('Patient not found.');
        const active = this.db.prepare("SELECT id FROM visits WHERE patient_id = ? AND status = 'in-progress' LIMIT 1")
            .get(patient.id) as any;
        if (active) throw new Error('Resolve the active encounter before archiving.');
        this.db.prepare('UPDATE patients SET active = 0, archive_reason = ? WHERE id = ?')
            .run(clean, patient.id);
        this.logAudit('ARCHIVE', 'patients', patient.id, actingUserId, `Archived chart: ${clean}`);
        return this.db.prepare('SELECT * FROM patients WHERE id = ?').get(patient.id);
    }

    unarchivePatient(id: number, actingUserId?: number) {
        const patient = this.db.prepare('SELECT id FROM patients WHERE id = ?').get(Number(id)) as any;
        if (!patient) throw new Error('Patient not found.');
        this.db.prepare('UPDATE patients SET active = 1, archive_reason = NULL WHERE id = ?').run(patient.id);
        this.logAudit('UNARCHIVE', 'patients', patient.id, actingUserId, 'Restored archived chart');
        return this.db.prepare('SELECT * FROM patients WHERE id = ?').get(patient.id);
    }

    getArchivedPatients() {
        return this.db.prepare(`SELECT * FROM patients
            WHERE (active = 0 OR merged_into IS NOT NULL) ORDER BY created_at DESC LIMIT 100`).all();
    }

    /**
     * Marks a visit entered-in-error with reason instead of deleting it.
     * The row stays (numbering, audit, merges); history views filter it.
     */
    markVisitEnteredInError(visitId: number, reason: string, actingUserId?: number) {
        const clean = String(reason || '').trim();
        if (!clean) throw new Error('A reason is required for entered-in-error.');
        const visit = this.db.prepare('SELECT id, status, facility_id FROM visits WHERE id = ?').get(Number(visitId)) as any;
        if (!visit) throw new Error('Visit not found.');
        this.assertSameFacility(visit, 'Visit');
        if (visit.status === 'in-progress') throw new Error('Active encounters cannot be marked entered-in-error.');
        const mark = this.db.transaction(() => {
            this.db.prepare(`UPDATE visits SET status = 'entered-in-error', correction_reason = ? WHERE id = ?`)
                .run(clean, visit.id);
            // The visit's order goes with it, so its medicines stop reading as current.
            this.endActivePrescription(visit.id, 'entered-in-error', clean, actingUserId);
        });
        mark();
        this.logAudit('ENTERED_IN_ERROR', 'visits', visit.id, actingUserId, `Visit marked entered-in-error: ${clean}`);
        return this.db.prepare('SELECT * FROM visits WHERE id = ?').get(visit.id);
    }

    saveVisit(visit: any, actingUserId?: number) {
        if (!visit.id) {
            throw new Error('New encounters must be created with beginConsultation');
        }
        if (visit.doctor_id) {
            const doc = this.getPractitioner(Number(visit.doctor_id));
            if (!doc) {
                throw new Error('Clinical authoring requires an active licensed practitioner');
            }
        }
        const existing = this.db.prepare('SELECT * FROM visits WHERE id = ?').get(visit.id);
        this.assertSameFacility(existing, 'Visit');
        if (existing?.status === 'in-progress') throw new Error('Use consultation progress commands for active encounters');
        if (existing && visit.prescription) {
            this.assertPrescriptionAllergySafety(existing.patient_id, visit.prescription, visit.allergy_override_reason);
        }

        const save = this.db.transaction(() => {
            // A changed prescription on a finished visit is a correction:
            // the old order is cancelled and a new version points at it.
            const correctedLines = existing && Array.isArray(visit.prescription)
                ? this.correctPrescription(existing, visit.prescription, visit.prescription_change_reason, actingUserId)
                : null;
            const data = {
                id: Number(visit.id),
                diagnosis: visit.diagnosis ?? '',
                prescription_json: correctedLines
                    ? JSON.stringify(correctedLines)
                    : Array.isArray(visit.prescription) || !existing
                        ? JSON.stringify(visit.prescription || [])
                        : existing.prescription_json ?? '[]',
                amount_paid: Number(visit.amount_paid || 0),
                symptoms: visit.symptoms ?? '',
                examination_notes: visit.examination_notes ?? '',
                diagnosis_type: visit.diagnosis_type ?? '',
                allergy_override_reason: visit.allergy_override_reason || null
            };
            const changed = existing ? ([
                ['diagnosis', 'diagnosis'], ['diagnosis_type', 'diagnosis type'], ['symptoms', 'symptoms'],
                ['examination_notes', 'examination notes'], ['amount_paid', 'fee']
            ] as const).filter(([field]) => String((data as any)[field] ?? '') !== String(existing[field] ?? ''))
                .map(([, label]) => label) : [];
            if (changed.length) {
                // Field names only: the audit trail carries no clinical text.
                this.logAudit('VISIT_CORRECT', 'visits', data.id, actingUserId, `Changed on a finished visit: ${changed.join(', ')}`);
            }
            return this.db.prepare(`
                UPDATE visits SET
                    diagnosis = @diagnosis,
                    prescription_json = @prescription_json,
                    amount_paid = @amount_paid,
                    symptoms = @symptoms,
                    examination_notes = @examination_notes,
                    diagnosis_type = @diagnosis_type,
                    allergy_override_reason = COALESCE(@allergy_override_reason, allergy_override_reason)
                WHERE id = @id
                `).run(data);
        });
        return save.immediate();
    }

    /**
     * Starts (or resumes) exactly one encounter for an exact queue episode.
     * startRequestId makes a lost-response retry return the original encounter.
     */
    beginConsultation(input: any, actingUserId: number) {
        const patientId = Number(input?.patientId);
        const queueEntryId = Number(input?.queueEntryId);
        const startRequestId = String(input?.startRequestId || '').trim();
        if (!Number.isInteger(patientId) || patientId <= 0 || !Number.isInteger(queueEntryId) || queueEntryId <= 0 || !startRequestId) {
            throw new Error('patientId, queueEntryId, and startRequestId are required');
        }

        const begin = this.db.transaction(() => {
            const retried = this.getStartRequest(startRequestId);
            if (retried) {
                return this.validateStartRetry(retried, {
                    operation: 'begin', patientId, queueEntryId, actingUserId
                });
            }

            const queue = this.db.prepare('SELECT * FROM patient_queue WHERE id = ?').get(queueEntryId);
            this.assertSameFacility(queue, 'Queue entry');

            if (!queue || queue.patient_id !== patientId || !['waiting', 'in-consult'].includes(queue.status)) {
                throw new Error('Patient does not have an active queue entry');
            }

            const active = this.db.prepare("SELECT * FROM visits WHERE patient_id = ? AND status = 'in-progress'").get(patientId);
            if (active) {
                if (active.queue_entry_id !== queue.id) throw new Error('Patient already has an active encounter for another queue entry');
                this.assertResponsiblePractitioner(active, actingUserId);
                if (queue.status === 'waiting') throw new Error('Active encounter must be resumed explicitly');
                this.recordStartRequest(startRequestId, 'begin', active.id, patientId, queue.id, actingUserId);
                return this.hydrateVisit(active);
            }

            const queueUpdate = this.db.prepare(`
                UPDATE patient_queue SET status = 'in-consult'
                WHERE id = ? AND patient_id = ? AND status = 'waiting'
            `).run(queue.id, patientId);
            if (queue.status === 'waiting' && queueUpdate.changes !== 1) throw new Error('Queue entry is no longer available');

            const { practitioner, licenseSnapshot, attributionReason } =
                this.resolveAttendingPractitioner(input, actingUserId);

            const result = this.db.prepare(`
                INSERT INTO visits (
                    patient_id, doctor_id, author_id, doctor_license_snapshot,
                    diagnosis, prescription_json, amount_paid,
                    symptoms, examination_notes, diagnosis_type, status,
                    started_at, updated_at, queue_entry_id, start_request_id,
                    start_operation, start_actor_id, care_context_ref, facility_id, department_id
                ) VALUES (?, ?, ?, ?, '', '[]', 0, '', '', '', 'in-progress', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, ?, ?, 'begin', ?, ?, ?, ?)
            `).run(patientId, practitioner.id, actingUserId, licenseSnapshot, queue.id, startRequestId, actingUserId,
                this.nextCareContextRef(), queue.facility_id ?? DEFAULT_FACILITY_ID, queue.department_id ?? null);
            this.recordStartRequest(startRequestId, 'begin', Number(result.lastInsertRowid), patientId, queue.id, actingUserId);
            this.linkPreConsultationVitals(queue.id, Number(result.lastInsertRowid));
            const attributed = attributionReason
                ? ` under ${practitioner.name} (reason: ${attributionReason})`
                : ` under ${practitioner.name}`;
            this.logAudit('ENCOUNTER_START', 'visits', result.lastInsertRowid, actingUserId, `Started encounter for queue entry ${queue.id}${attributed}`);
            return this.getEncounterById(Number(result.lastInsertRowid));
        });

        return begin.immediate();
    }

    getActiveConsultation(patientId: number, actingUserId: number) {
        const row = this.db.prepare(`
            SELECT * FROM visits WHERE patient_id = ? AND status = 'in-progress'
            ORDER BY started_at DESC, id DESC LIMIT 1
        `).get(Number(patientId));
        if (row) this.assertResponsiblePractitioner(row, actingUserId);
        return row ? this.hydrateVisit(row) : null;
    }

    resumeConsultation(input: any, actingUserId: number) {
        const encounterId = Number(input?.encounterId);
        if (!Number.isInteger(encounterId) || encounterId <= 0) throw new Error('encounterId is required');

        const resume = this.db.transaction(() => {
            const encounter = this.db.prepare('SELECT * FROM visits WHERE id = ?').get(encounterId);
            if (!encounter || encounter.status !== 'in-progress' || !encounter.queue_entry_id) {
                throw new Error('Active encounter not found');
            }
            this.assertResponsiblePractitioner(encounter, actingUserId);
            const queue = this.getExactEncounterQueue(encounter, ['waiting', 'in-consult'], 'Encounter queue entry cannot be resumed');
            if (queue.status === 'waiting') {
                const claimed = this.db.prepare(`
                    UPDATE patient_queue SET status = 'in-consult'
                    WHERE id = ? AND patient_id = ? AND status = 'waiting'
                `).run(queue.id, encounter.patient_id);
                if (claimed.changes !== 1) throw new Error('Queue entry is no longer available');
                this.logAudit('ENCOUNTER_RESUME', 'visits', encounterId, actingUserId, `Resumed queue entry ${queue.id}`);
            }
            return this.getEncounterById(encounterId);
        });
        return resume.immediate();
    }

    saveConsultationProgress(input: any, actingUserId: number) {
        const encounterId = Number(input?.encounterId);
        if (!Number.isInteger(encounterId) || encounterId <= 0) throw new Error('encounterId is required');

        const save = this.db.transaction(() => {
            const encounter = this.db.prepare('SELECT * FROM visits WHERE id = ?').get(encounterId);
            if (!encounter) throw new Error('Encounter not found');
            if (encounter.status !== 'in-progress') throw new Error('Completed encounters cannot be changed as progress');
            this.assertResponsiblePractitioner(encounter, actingUserId);
            this.getExactEncounterQueue(encounter, ['in-consult'], 'Encounter queue entry is not in consultation');
            this.updateEncounterClinicalData(encounterId, input.visit, actingUserId);
            this.logAudit('ENCOUNTER_PROGRESS', 'visits', encounterId, actingUserId, 'Saved consultation progress');
            return this.getEncounterById(encounterId);
        });
        return save.immediate();
    }

    completeConsultation(input: any, actingUserId: number) {
        const encounterId = Number(input?.encounterId);
        if (!Number.isInteger(encounterId) || encounterId <= 0) throw new Error('encounterId is required');
        if (!input?.visit) throw new Error('visit is required to complete an encounter');

        const complete = this.db.transaction(() => {
            const encounter = this.db.prepare('SELECT * FROM visits WHERE id = ?').get(encounterId);
            if (!encounter) throw new Error('Encounter not found');
            this.assertResponsiblePractitioner(encounter, actingUserId);
            // A repeated Finish after response loss is a successful no-op.
            if (encounter.status === 'finished') {
                this.getExactEncounterQueue(encounter, ['completed'], 'Completed encounter queue entry is inconsistent');
                return this.hydrateVisit(encounter);
            }
            if (encounter.status !== 'in-progress' || !encounter.queue_entry_id) throw new Error('Encounter is not completable');
            this.getExactEncounterQueue(encounter, ['in-consult'], 'Queue entry is not in consultation');
            // Finishing signs the prescription: every line must be complete.
            const rxLines = this.finalizeOrThrow(input.visit?.prescription);

            const queueUpdate = this.db.prepare(`
                UPDATE patient_queue SET status = 'completed'
                WHERE id = ? AND patient_id = ? AND status = 'in-consult'
            `).run(encounter.queue_entry_id, encounter.patient_id);
            if (queueUpdate.changes !== 1) throw new Error('Queue entry is not in consultation');

            this.updateEncounterClinicalData(encounterId, { ...input.visit, prescription: rxLines }, actingUserId);
            if (rxLines.length > 0) {
                const requester = this.getPractitioner(Number(encounter.doctor_id));
                if (!requester) throw new Error('Clinical authoring requires an active licensed practitioner');
                this.insertPrescription(encounter, rxLines, requester.id, encounter.doctor_license_snapshot, null, 1);
                this.syncEncounterMedications(encounter.patient_id, rxLines, actingUserId);
            }
            this.db.prepare(`
                UPDATE visits SET status = 'finished', completed_at = CURRENT_TIMESTAMP,
                    updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'in-progress'
            `).run(encounterId);
            this.logAudit('ENCOUNTER_COMPLETE', 'visits', encounterId, actingUserId, `Completed queue entry ${encounter.queue_entry_id}`);
            return this.getEncounterById(encounterId);
        });
        const completed = complete.immediate();
        // Close the booking loop automatically: an arrived appointment fed by
        // this queue entry fulfills against the finished visit when the
        // treating practitioner matches the booking (or an admin completes).
        // Anything else stays arrived for explicit linking from the day view.
        this.autoFulfillAppointment(completed.queue_entry_id, completed.id, actingUserId);
        return completed;
    }

    /**
     * Best-effort booking fulfillment on the completion path (#19). Never
     * throws: completion must not fail because a booking names someone else.
     */
    private autoFulfillAppointment(queueEntryId: unknown, visitId: number, actingUserId: number) {
        const qid = Number(queueEntryId);
        if (!qid) return;
        const booking = this.db.prepare(
            `SELECT id, doctor_id, status FROM appointments WHERE queue_entry_id = ? AND status = 'arrived' LIMIT 1`
        ).get(qid) as any;
        if (!booking) return;
        const actor = this.db.prepare('SELECT role FROM users WHERE id = ?').get(Number(actingUserId)) as any;
        if (actor?.role !== 'admin' && booking.doctor_id != null && Number(booking.doctor_id) !== Number(actingUserId)) return;
        try {
            this.fulfillAppointment(Number(booking.id), visitId, actingUserId);
        } catch (e) {
            console.error('Auto-fulfill skipped:', e instanceof Error ? e.message : e);
        }
    }

    postponeConsultation(input: any, actingUserId: number) {
        const encounterId = Number(input?.encounterId);
        if (!Number.isInteger(encounterId) || encounterId <= 0) throw new Error('encounterId is required');

        const postpone = this.db.transaction(() => {
            const encounter = this.db.prepare('SELECT * FROM visits WHERE id = ?').get(encounterId);
            if (!encounter || encounter.status !== 'in-progress' || !encounter.queue_entry_id) throw new Error('Active encounter not found');
            this.assertResponsiblePractitioner(encounter, actingUserId);
            this.getExactEncounterQueue(encounter, ['in-consult'], 'Queue entry is not in consultation');

            const queueUpdate = this.db.prepare(`
                UPDATE patient_queue SET status = 'waiting'
                WHERE id = ? AND patient_id = ? AND status = 'in-consult'
            `).run(encounter.queue_entry_id, encounter.patient_id);
            if (queueUpdate.changes !== 1) throw new Error('Queue entry is not in consultation');

            this.updateEncounterClinicalData(encounterId, input.visit, actingUserId);
            this.logAudit('ENCOUNTER_POSTPONE', 'visits', encounterId, actingUserId, `Postponed queue entry ${encounter.queue_entry_id}`);
            return this.getEncounterById(encounterId);
        });
        return postpone.immediate();
    }

    beginNextConsultation(input: any, actingUserId: number) {
        const startRequestId = String(input?.startRequestId || '').trim();
        if (!startRequestId) throw new Error('startRequestId is required');

        const beginNext = this.db.transaction(() => {
            const existingRequest = this.getStartRequest(startRequestId);
            if (existingRequest) {
                return this.validateStartRetry(existingRequest, {
                    operation: 'next',
                    actingUserId
                });
            }

            const { practitioner, licenseSnapshot, attributionReason } =
                this.resolveAttendingPractitioner(input, actingUserId);

            const queue = this.db.prepare(`
                SELECT q.*
                FROM patient_queue q
                WHERE q.status = 'waiting' AND q.facility_id = ?
                  AND NOT EXISTS (
                    SELECT 1 FROM visits v2
                    WHERE v2.patient_id = q.patient_id AND v2.status = 'in-progress'
                  )
                ORDER BY q.priority DESC, q.check_in_time ASC, q.id ASC
                LIMIT 1
            `).get(this.facilityId());
            if (!queue) return null;

            const claimed = this.db.prepare(`
                UPDATE patient_queue
                SET status = 'in-consult'
                WHERE id = ? AND status = 'waiting'
            `).run(queue.id);
            if (claimed.changes !== 1) throw new Error('Next queue entry was already claimed');
            const result = this.db.prepare(`
                INSERT INTO visits (
                    patient_id, doctor_id, author_id, doctor_license_snapshot,
                    diagnosis, prescription_json, amount_paid,
                    symptoms, examination_notes, diagnosis_type, status,
                    started_at, updated_at, queue_entry_id, start_request_id,
                    start_operation, start_actor_id, care_context_ref, facility_id, department_id
                ) VALUES (?, ?, ?, ?, '', '[]', 0, '', '', '', 'in-progress', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, ?, ?, 'next', ?, ?, ?, ?)
            `).run(queue.patient_id, practitioner.id, actingUserId, licenseSnapshot, queue.id, startRequestId, actingUserId,
                this.nextCareContextRef(), queue.facility_id ?? DEFAULT_FACILITY_ID, queue.department_id ?? null);
            this.recordStartRequest(startRequestId, 'next', Number(result.lastInsertRowid), queue.patient_id, queue.id, actingUserId);
            this.linkPreConsultationVitals(queue.id, Number(result.lastInsertRowid));
            const attributedNext = attributionReason
                ? ` under ${practitioner.name} (reason: ${attributionReason})`
                : ` under ${practitioner.name}`;
            this.logAudit('ENCOUNTER_START', 'visits', result.lastInsertRowid, actingUserId, `Started next encounter for queue entry ${queue.id}${attributedNext}`);
            return this.getEncounterById(Number(result.lastInsertRowid));
        });
        return beginNext.immediate();
    }

    private updateEncounterClinicalData(encounterId: number, visit: any, actingUserId?: number) {
        if (!visit) return;
        const existing = this.db.prepare('SELECT patient_id FROM visits WHERE id = ?').get(encounterId);
        if (existing && visit.prescription) {
            this.assertPrescriptionAllergySafety(existing.patient_id, visit.prescription, visit.allergy_override_reason);
        }
        const data = {
            id: encounterId,
            diagnosis: visit.diagnosis ?? '',
            prescription_json: JSON.stringify(visit.prescription || []),
            amount_paid: Number(visit.amount_paid || 0),
            symptoms: visit.symptoms ?? '',
            examination_notes: visit.examination_notes ?? '',
            diagnosis_type: visit.diagnosis_type ?? '',
            allergy_override_reason: visit.allergy_override_reason || null
        };
        this.db.prepare(`
            UPDATE visits SET diagnosis = @diagnosis, prescription_json = @prescription_json,
                amount_paid = @amount_paid, symptoms = @symptoms,
                examination_notes = @examination_notes, diagnosis_type = @diagnosis_type,
                allergy_override_reason = COALESCE(@allergy_override_reason, allergy_override_reason),
                updated_at = CURRENT_TIMESTAMP
            WHERE id = @id AND status = 'in-progress'
        `).run(data);
        if (existing && Object.prototype.hasOwnProperty.call(visit, 'follow_up_date')) {
            this.setEncounterFollowUp(encounterId, existing.patient_id, visit.follow_up_date);
        }
        if (existing && Array.isArray(visit.investigations)) {
            this.syncEncounterInvestigations(encounterId, existing.patient_id, visit.investigations, actingUserId);
        }
    }

    /**
     * The encounter's ordered tests: new codes are ordered, codes no longer
     * listed are dropped while still unresulted. Resulted and cancelled
     * orders are history and never change here.
     */
    private syncEncounterInvestigations(encounterId: number, patientId: number, items: any[], actingUserId?: number) {
        const wanted = new Map<string, string>();
        for (const item of items) {
            const code = String(item?.code ?? '').trim().slice(0, 40);
            const name = String(item?.name ?? '').trim().slice(0, 120);
            if (code && name) wanted.set(code, name);
        }
        if (wanted.size > 30) throw new Error('At most 30 investigations per visit');
        const current = this.db.prepare('SELECT id, test_code, status FROM lab_orders WHERE visit_id = ?').all(encounterId) as any[];
        for (const row of current) {
            if (row.status === 'ordered' && !wanted.has(row.test_code)) {
                this.db.prepare("DELETE FROM lab_orders WHERE id = ? AND status = 'ordered'").run(row.id);
            }
        }
        const insert = this.db.prepare(`
            INSERT INTO lab_orders (visit_id, patient_id, facility_id, test_code, test_name, ordered_by)
            VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(visit_id, test_code) DO NOTHING
        `);
        for (const [code, name] of wanted) insert.run(encounterId, patientId, this.facilityId(), code, name, actingUserId ?? null);
    }

    // -- Pharmacy stock (v60) ------------------------------------------

    private static stockKey(medicineId: unknown, name: unknown): string {
        const id = Number(medicineId);
        return Number.isInteger(id) && id > 0 ? `id:${id}` : `name:${String(name || '').trim().toLowerCase()}`;
    }

    /**
     * Stock by medicine for this facility: on hand (unexpired), nearest
     * expiry, low-stock and expiring-soon flags, and the batches behind it.
     */
    getStock() {
        const facilityId = this.facilityId();
        const batches = this.db.prepare(`
            SELECT *, (expiry_date < date('now', 'localtime')) AS expired,
                   (expiry_date < date('now', 'localtime', '+60 days')) AS expiring_soon
            FROM stock_batches WHERE facility_id = ?
            ORDER BY medicine_name COLLATE NOCASE, expiry_date
        `).all(facilityId) as any[];
        const levels = new Map<string, number>((this.db.prepare(
            'SELECT medicine_key, reorder_level FROM stock_reorder_levels WHERE facility_id = ?'
        ).all(facilityId) as any[]).map((r) => [r.medicine_key, Number(r.reorder_level)]));
        const items = new Map<string, any>();
        for (const b of batches) {
            const key = DatabaseService.stockKey(b.medicine_id, b.medicine_name);
            const item = items.get(key) ?? { key, medicine_id: b.medicine_id, medicine_name: b.medicine_name, unit: b.unit,
                on_hand: 0, expired_qty: 0, nearest_expiry: null, batches: [] as any[] };
            items.set(key, item);
            // Used-up batches still list the medicine (so it shows as out of stock), not the batch.
            if (b.qty_on_hand <= 0) continue;
            if (b.expired) item.expired_qty += b.qty_on_hand;
            else {
                item.on_hand += b.qty_on_hand;
                if (!item.nearest_expiry || b.expiry_date < item.nearest_expiry) item.nearest_expiry = b.expiry_date;
            }
            item.batches.push({ ...b, expired: !!b.expired, expiring_soon: !!b.expiring_soon });
            items.set(key, item);
        }
        for (const [key, level] of levels) {
            if (!items.has(key) && level > 0 && key.startsWith('id:')) {
                const med = this.db.prepare('SELECT id, name FROM medicine_catalog WHERE id = ?').get(Number(key.slice(3))) as any;
                if (med) items.set(key, { key, medicine_id: med.id, medicine_name: med.name, unit: 'unit', on_hand: 0, expired_qty: 0, nearest_expiry: null, batches: [] });
            }
        }
        return [...items.values()].map((item) => {
            const reorder = levels.get(item.key) ?? 0;
            return {
                ...item,
                reorder_level: reorder,
                low: reorder > 0 && item.on_hand <= reorder,
                expiring_soon: item.batches.some((b: any) => !b.expired && b.expiring_soon)
            };
        }).sort((a, b) => String(a.medicine_name).localeCompare(String(b.medicine_name)));
    }

    /** Records a delivery: one new batch and its receive move. */
    receiveStock(input: any, actingUserId?: number) {
        const name = String(input?.medicine_name ?? '').trim().slice(0, 160);
        const batchNo = String(input?.batch_no ?? '').trim().slice(0, 60);
        const expiry = String(input?.expiry_date ?? '').trim();
        const qty = Number(input?.qty);
        const mrp = Number(input?.mrp ?? 0);
        const cost = input?.cost == null || input.cost === '' ? null : Number(input.cost);
        const medicineId = Number(input?.medicine_id) > 0 ? Number(input.medicine_id) : null;
        if (!name) throw new Error('Medicine name is required');
        if (!batchNo) throw new Error('Batch number is required');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(expiry) || Number.isNaN(Date.parse(`${expiry}T00:00:00Z`))) throw new Error('Expiry must be a date (YYYY-MM-DD)');
        if (!Number.isInteger(qty) || qty <= 0 || qty > 100000) throw new Error('Quantity must be a whole number above 0');
        if (!Number.isFinite(mrp) || mrp < 0) throw new Error('MRP must be 0 or more');
        if (cost != null && (!Number.isFinite(cost) || cost < 0)) throw new Error('Cost must be 0 or more');
        const facilityId = this.facilityId();
        const receive = this.db.transaction(() => {
            const batch = this.db.prepare(`
                INSERT INTO stock_batches (facility_id, medicine_id, medicine_name, batch_no, expiry_date, unit, qty_on_hand, mrp, cost, supplier, received_by)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(facilityId, medicineId, name, batchNo, expiry, String(input?.unit || 'unit').slice(0, 20), qty, mrp, cost,
                input?.supplier ? String(input.supplier).slice(0, 120) : null, actingUserId ?? null);
            const batchId = Number(batch.lastInsertRowid);
            this.db.prepare(`INSERT INTO stock_moves (batch_id, facility_id, kind, qty, created_by) VALUES (?, ?, 'receive', ?, ?)`)
                .run(batchId, facilityId, qty, actingUserId ?? null);
            this.logAudit('INSERT', 'stock_batches', batchId, actingUserId, `Received ${qty} ${name} (batch ${batchNo}, exp ${expiry})`);
            return { id: batchId };
        });
        return receive();
    }

    /** Corrects a batch's count (damage, expiry write-off, recount) with a reason. */
    adjustStock(input: any, actingUserId?: number) {
        const batchId = Number(input?.batch_id);
        const delta = Number(input?.qty_delta);
        const reason = String(input?.reason ?? '').trim();
        if (!Number.isInteger(batchId) || batchId <= 0) throw new Error('batch_id is required');
        if (!Number.isInteger(delta) || delta === 0) throw new Error('Change must be a whole number, not 0');
        if (!reason) throw new Error('A reason is required to adjust stock');
        const batch = this.db.prepare('SELECT * FROM stock_batches WHERE id = ?').get(batchId) as any;
        if (!batch) throw new Error('Batch not found');
        this.assertSameFacility(batch, 'Batch');
        if (batch.qty_on_hand + delta < 0) throw new Error(`Only ${batch.qty_on_hand} left in this batch`);
        const adjust = this.db.transaction(() => {
            this.db.prepare('UPDATE stock_batches SET qty_on_hand = qty_on_hand + ? WHERE id = ?').run(delta, batchId);
            this.db.prepare(`INSERT INTO stock_moves (batch_id, facility_id, kind, qty, reason, created_by) VALUES (?, ?, 'adjust', ?, ?, ?)`)
                .run(batchId, batch.facility_id, delta, reason.slice(0, 300), actingUserId ?? null);
            this.logAudit('UPDATE', 'stock_batches', batchId, actingUserId, `Adjusted ${batch.medicine_name} by ${delta}: ${reason}`);
        });
        adjust();
        return { id: batchId, qty_on_hand: batch.qty_on_hand + delta };
    }

    setReorderLevel(input: any) {
        const level = Number(input?.reorder_level);
        if (!Number.isInteger(level) || level < 0) throw new Error('Reorder level must be a whole number, 0 or more');
        const key = DatabaseService.stockKey(input?.medicine_id, input?.medicine_name);
        if (key === 'name:') throw new Error('Medicine is required');
        this.db.prepare(`INSERT INTO stock_reorder_levels (facility_id, medicine_key, reorder_level) VALUES (?, ?, ?)
            ON CONFLICT(facility_id, medicine_key) DO UPDATE SET reorder_level = excluded.reorder_level`).run(this.facilityId(), key, level);
        return { key, reorder_level: level };
    }

    /**
     * The batches that can fill a prescription line. A catalog medicine also
     * takes stock received under its name alone, and a typed line takes stock
     * of that name even where the delivery was matched to the catalog.
     */
    private static stockMatch(medicineId: unknown, name: unknown, prefix = '') {
        const byName = `LOWER(TRIM(${prefix}medicine_name)) = ?`;
        const arg = String(name || '').trim().toLowerCase();
        const id = Number(medicineId);
        return Number.isInteger(id) && id > 0
            ? { sql: `(${prefix}medicine_id = ? OR (${prefix}medicine_id IS NULL AND ${byName}))`, args: [id, arg] }
            : { sql: byName, args: [arg] };
    }

    /**
     * What to hand over for a finished visit: each active prescription line
     * with its prescribed quantity, what is in stock (unexpired), and what
     * was already dispensed for this visit.
     */
    getDispensePlan(visitId: number) {
        const id = Number(visitId);
        const visit = this.db.prepare('SELECT id, patient_id, status, facility_id FROM visits WHERE id = ?').get(id) as any;
        if (!visit) throw new Error('Visit not found');
        this.assertSameFacility(visit, 'Visit');
        const rx = this.db.prepare(`SELECT id FROM prescriptions WHERE visit_id = ? AND status = 'active' ORDER BY version DESC LIMIT 1`).get(id) as any;
        const items = rx ? this.prescriptionItems(rx.id) : [];
        const facilityId = this.facilityId();
        const lines = items.map((item: any) => {
            const match = DatabaseService.stockMatch(item.medicine_id, item.medicine);
            const moved = DatabaseService.stockMatch(item.medicine_id, item.medicine, 'b.');
            const stock = this.db.prepare(`SELECT COALESCE(SUM(qty_on_hand), 0) AS qty, MIN(mrp) AS mrp FROM stock_batches
                WHERE facility_id = ? AND ${match.sql} AND qty_on_hand > 0 AND expiry_date >= date('now', 'localtime')`).get(facilityId, ...match.args) as any;
            const dispensed = this.db.prepare(`SELECT COALESCE(-SUM(m.qty), 0) AS qty FROM stock_moves m JOIN stock_batches b ON b.id = m.batch_id
                WHERE m.visit_id = ? AND m.kind = 'dispense' AND ${moved.sql}`).get(id, ...moved.args) as any;
            const prescribed = item.quantity != null && Number.isFinite(Number(item.quantity)) ? Math.ceil(Number(item.quantity)) : null;
            return {
                medicine: item.medicine, medicine_id: item.medicine_id ?? null, form: item.form,
                dosage: item.dosage, frequency: item.frequency, duration: item.duration,
                prescribed_qty: prescribed, quantity_unit: item.quantity_unit ?? null,
                in_stock: Number(stock?.qty || 0), dispensed_qty: Number(dispensed?.qty || 0)
            };
        });
        return { visit_id: id, patient_id: visit.patient_id, status: visit.status, lines };
    }

    /**
     * Hands over medicines for a finished visit, first-expiring batch first.
     * Refuses expired stock and short stock for any line, so nothing is
     * half-dispensed. Returns what was taken from which batch and its MRP total.
     */
    dispenseVisit(input: any, actingUserId?: number) {
        const visitId = Number(input?.visitId);
        const plan = this.getDispensePlan(visitId);
        if (plan.status !== 'finished') throw new Error('Finish the consultation before dispensing');
        const wanted = (Array.isArray(input?.lines) ? input.lines : [])
            .map((l: any) => ({ medicine: String(l?.medicine ?? '').trim(), medicine_id: Number(l?.medicine_id) > 0 ? Number(l.medicine_id) : null, qty: Number(l?.qty) }))
            .filter((l: any) => l.medicine && l.qty !== 0);
        if (wanted.length === 0) throw new Error('Nothing to dispense');
        const facilityId = this.facilityId();
        const dispense = this.db.transaction(() => {
            const taken: any[] = [];
            let total = 0;
            for (const line of wanted) {
                if (!Number.isInteger(line.qty) || line.qty < 0 || line.qty > 10000) throw new Error(`Quantity for ${line.medicine} must be a whole number`);
                const match = DatabaseService.stockMatch(line.medicine_id, line.medicine);
                const batches = this.db.prepare(`SELECT * FROM stock_batches WHERE facility_id = ? AND ${match.sql}
                    AND qty_on_hand > 0 AND expiry_date >= date('now', 'localtime') ORDER BY expiry_date, id`).all(facilityId, ...match.args) as any[];
                const available = batches.reduce((sum, b) => sum + b.qty_on_hand, 0);
                if (available < line.qty) throw new Error(`Only ${available} of ${line.medicine} in stock (unexpired)`);
                let left = line.qty;
                for (const b of batches) {
                    if (left === 0) break;
                    const take = Math.min(left, b.qty_on_hand);
                    this.db.prepare('UPDATE stock_batches SET qty_on_hand = qty_on_hand - ? WHERE id = ? AND qty_on_hand >= ?').run(take, b.id, take);
                    this.db.prepare(`INSERT INTO stock_moves (batch_id, facility_id, kind, qty, visit_id, patient_id, created_by)
                        VALUES (?, ?, 'dispense', ?, ?, ?, ?)`).run(b.id, facilityId, -take, visitId, plan.patient_id, actingUserId ?? null);
                    taken.push({ medicine: line.medicine, batch_no: b.batch_no, expiry_date: b.expiry_date, qty: take, mrp: b.mrp });
                    total += take * Number(b.mrp || 0);
                    left -= take;
                }
            }
            this.logAudit('INSERT', 'stock_moves', visitId, actingUserId, `Dispensed ${taken.length} batch line(s) for visit ${visitId}`);
            return { visit_id: visitId, taken, total: Math.round(total * 100) / 100 };
        });
        return dispense();
    }

    /** A patient's investigations, newest first, each with its results. */
    getLabOrders(patientId: number) {
        const id = Number(patientId);
        if (!Number.isInteger(id) || id <= 0) throw new Error('patientId is required');
        const orders = this.db.prepare(`
            SELECT o.*, v.date AS visit_date, u.name AS ordered_by_name
            FROM lab_orders o
            JOIN visits v ON v.id = o.visit_id
            LEFT JOIN users u ON u.id = o.ordered_by
            WHERE o.patient_id = ? AND o.facility_id = ? AND v.status != 'entered-in-error'
            ORDER BY o.ordered_at DESC, o.id DESC
        `).all(id, this.facilityId()) as any[];
        const results = this.db.prepare(`
            SELECT * FROM lab_results WHERE patient_id = ? ORDER BY recorded_at ASC, id ASC
        `).all(id) as any[];
        const byOrder = new Map<number, any[]>();
        for (const r of results) {
            const list = byOrder.get(r.order_id) ?? [];
            list.push(r);
            byOrder.set(r.order_id, list);
        }
        // Who withdrew a set of values and why; the values themselves are not returned.
        const errors = this.db.prepare(`
            SELECT e.order_id, e.reason, e.marked_at, u.name AS marked_by_name
            FROM lab_result_errors e LEFT JOIN users u ON u.id = e.marked_by
            WHERE e.patient_id = ? ORDER BY e.id
        `).all(id) as any[];
        return orders.map((o) => ({ ...o, results: byOrder.get(o.id) ?? [], errors: errors.filter((e) => e.order_id === o.id) }));
    }

    /**
     * Takes a test's results off the chart, for values typed on the wrong
     * patient or the wrong test. They are kept in lab_result_errors, and the
     * test goes back to awaiting results.
     */
    markLabResultsEnteredInError(input: any, actingUserId?: number) {
        const orderId = Number(input?.orderId);
        const reason = String(input?.reason ?? '').trim();
        if (!Number.isInteger(orderId) || orderId <= 0) throw new Error('orderId is required');
        if (!reason) throw new Error('A reason is required for entered-in-error.');
        const order = this.db.prepare('SELECT * FROM lab_orders WHERE id = ?').get(orderId) as any;
        if (!order) throw new Error('Lab order not found');
        this.assertSameFacility(order, 'Lab order');
        const mark = this.db.transaction(() => {
            const results = this.db.prepare('SELECT * FROM lab_results WHERE order_id = ? ORDER BY id').all(orderId) as any[];
            if (results.length === 0) throw new Error('This test has no results to mark');
            this.db.prepare(`INSERT INTO lab_result_errors
                (order_id, patient_id, reason, marked_by, results_json, result_note, resulted_by, resulted_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
                .run(orderId, order.patient_id, reason.slice(0, 500), actingUserId ?? null, JSON.stringify(results),
                    order.result_note ?? null, order.resulted_by ?? null, order.resulted_at ?? null);
            this.db.prepare('DELETE FROM lab_results WHERE order_id = ?').run(orderId);
            this.db.prepare(`UPDATE lab_orders SET status = 'ordered', resulted_by = NULL, resulted_at = NULL,
                result_note = NULL WHERE id = ?`).run(orderId);
            this.logAudit('ENTERED_IN_ERROR', 'lab_results', orderId, actingUserId,
                `${results.length} result(s) for ${order.test_name} marked entered-in-error: ${reason}`);
        });
        mark();
        return this.getLabOrders(order.patient_id).find((o: any) => o.id === orderId);
    }

    /**
     * Records the values for an ordered test and marks it resulted. Numbers
     * are flagged H/L against the range given (or the catalog's); text
     * values are stored as written. Re-saving corrects values and is audited.
     */
    saveLabResults(input: any, actingUserId?: number) {
        const orderId = Number(input?.orderId);
        if (!Number.isInteger(orderId) || orderId <= 0) throw new Error('orderId is required');
        const values = Array.isArray(input?.values) ? input.values : [];
        const order = this.db.prepare('SELECT * FROM lab_orders WHERE id = ?').get(orderId) as any;
        if (!order) throw new Error('Lab order not found');
        this.assertSameFacility(order, 'Lab order');
        if (order.status === 'cancelled') throw new Error('This test was cancelled');
        const orderVisit = this.db.prepare('SELECT status FROM visits WHERE id = ?').get(order.visit_id) as any;
        if (orderVisit?.status === 'entered-in-error') throw new Error('This test belongs to a visit marked entered-in-error');
        const rows: any[] = [];
        const cleared: string[] = [];
        for (const v of values) {
            const code = String(v?.analyte_code ?? '').trim();
            const name = String(v?.analyte_name ?? '').trim();
            if (!code || !name) continue;
            const rawText = v?.value == null ? '' : String(v.value).trim();
            // A value blanked in a correction is withdrawn, not kept.
            if (!rawText) { cleared.push(code); continue; }
            const num = parseLabNumber(rawText);
            const isNum = !v?.text && num != null;
            const low = v?.ref_low == null || v.ref_low === '' ? null : Number(v.ref_low);
            const high = v?.ref_high == null || v.ref_high === '' ? null : Number(v.ref_high);
            let flag: 'H' | 'L' | null = null;
            if (isNum) flag = flagResult(num, low, high);
            rows.push({ code, name: name.slice(0, 120), num: isNum ? num : null, text: isNum ? null : rawText.slice(0, 500),
                unit: v?.unit ? String(v.unit).slice(0, 20) : null, low, high, flag });
        }
        if (rows.length === 0) throw new Error('Enter at least one result value');
        const save = this.db.transaction(() => {
            const upsert = this.db.prepare(`
                INSERT INTO lab_results (order_id, patient_id, analyte_code, analyte_name, value_num, value_text, unit, ref_low, ref_high, flag, recorded_by)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(order_id, analyte_code) DO UPDATE SET
                    value_num = excluded.value_num, value_text = excluded.value_text, unit = excluded.unit,
                    ref_low = excluded.ref_low, ref_high = excluded.ref_high, flag = excluded.flag,
                    recorded_by = excluded.recorded_by, recorded_at = CURRENT_TIMESTAMP
            `);
            const withdraw = this.db.prepare('DELETE FROM lab_results WHERE order_id = ? AND analyte_code = ?');
            for (const code of cleared) withdraw.run(orderId, code);
            for (const r of rows) {
                upsert.run(orderId, order.patient_id, r.code, r.name, r.num, r.text, r.unit,
                    Number.isFinite(r.low) ? r.low : null, Number.isFinite(r.high) ? r.high : null, r.flag, actingUserId ?? null);
            }
            this.db.prepare(`UPDATE lab_orders SET status = 'resulted', resulted_by = ?, resulted_at = CURRENT_TIMESTAMP,
                result_note = ? WHERE id = ?`).run(actingUserId ?? null, input?.note ? String(input.note).slice(0, 1000) : null, orderId);
            this.logAudit(order.status === 'resulted' ? 'UPDATE' : 'INSERT', 'lab_results', orderId, actingUserId,
                `${order.status === 'resulted' ? 'Corrected' : 'Recorded'} ${rows.length} result(s) for ${order.test_name}`
                + (order.status === 'resulted' && cleared.length ? ` (blank: ${cleared.join(', ')})` : ''));
        });
        save();
        return this.getLabOrders(order.patient_id).find((o: any) => o.id === orderId);
    }

    /** Cancels a test that was ordered but not done, with a reason. */
    cancelLabOrder(input: any, actingUserId?: number) {
        const orderId = Number(input?.orderId);
        const reason = String(input?.reason ?? '').trim();
        if (!Number.isInteger(orderId) || orderId <= 0) throw new Error('orderId is required');
        if (!reason) throw new Error('A reason is required to cancel a test');
        const order = this.db.prepare('SELECT * FROM lab_orders WHERE id = ?').get(orderId) as any;
        if (!order) throw new Error('Lab order not found');
        this.assertSameFacility(order, 'Lab order');
        if (order.status !== 'ordered') throw new Error('Only a test still awaiting results can be cancelled');
        const result = this.db.prepare(`UPDATE lab_orders SET status = 'cancelled', cancel_reason = ? WHERE id = ? AND status = 'ordered'`)
            .run(reason.slice(0, 500), orderId);
        this.logAudit('UPDATE', 'lab_orders', orderId, actingUserId, `Cancelled ${order.test_name}: ${reason}`);
        return result;
    }

    /**
     * The encounter's "review after" date: a valid YYYY-MM-DD opens (or
     * moves) its follow-up; empty clears an open one. Closed follow-ups are
     * history and stay as they are.
     */
    private setEncounterFollowUp(encounterId: number, patientId: number, value: unknown) {
        const raw = value == null ? '' : String(value).trim();
        if (!raw) {
            this.db.prepare("DELETE FROM follow_ups WHERE visit_id = ? AND status = 'open'").run(encounterId);
            return;
        }
        if (!/^\d{4}-\d{2}-\d{2}$/.test(raw) || Number.isNaN(Date.parse(`${raw}T00:00:00Z`))) {
            throw new Error('Follow-up date must be YYYY-MM-DD');
        }
        this.db.prepare(`
            INSERT INTO follow_ups (visit_id, patient_id, facility_id, due_date)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(visit_id) DO UPDATE SET due_date = excluded.due_date
            WHERE follow_ups.status = 'open'
        `).run(encounterId, patientId, this.facilityId(), raw);
    }

    /**
     * Open follow-ups due on or before `through` (default: a week from
     * today, clinic-local), oldest first. `seen_since` marks a patient who
     * already had a later finished visit, so the desk can close it as done.
     */
    getFollowUps(through?: string) {
        const until = typeof through === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(through) ? through : null;
        return this.db.prepare(`
            SELECT f.id, f.visit_id, f.patient_id, f.due_date, f.status,
                   p.name AS patient_name, p.mobile, p.age, p.gender,
                   v.date AS visit_date, v.diagnosis,
                   u.name AS doctor_name,
                   CAST(julianday(f.due_date) - julianday(date('now', 'localtime')) AS INTEGER) AS days_until_due,
                   EXISTS (
                       SELECT 1 FROM visits later
                       WHERE later.patient_id = f.patient_id AND later.id != f.visit_id
                         AND later.status = 'finished' AND later.date > v.date
                   ) AS seen_since,
                   EXISTS (
                       SELECT 1 FROM patient_queue q
                       WHERE q.patient_id = f.patient_id AND q.status NOT IN ('completed', 'removed')
                   ) AS in_queue
            FROM follow_ups f
            JOIN patients p ON p.id = f.patient_id
            JOIN visits v ON v.id = f.visit_id
            LEFT JOIN users u ON u.id = v.doctor_id
            WHERE f.status = 'open' AND f.facility_id = ?
              AND v.status = 'finished'
              AND p.merged_into IS NULL AND p.active != 0
              AND f.due_date <= COALESCE(?, date('now', 'localtime', '+7 days'))
            ORDER BY f.due_date ASC, f.id ASC
        `).all(this.facilityId(), until).map((row: any) => ({
            ...row,
            seen_since: !!row.seen_since,
            in_queue: !!row.in_queue
        }));
    }

    /** Closes an open follow-up as done (patient came back or was called) or dismissed (with a reason). */
    closeFollowUp(input: any, actingUserId?: number) {
        const id = Number(input?.id);
        const status = input?.status;
        const reason = String(input?.reason ?? '').trim();
        if (!Number.isInteger(id) || id <= 0) throw new Error('Follow-up id is required');
        if (status !== 'done' && status !== 'dismissed') throw new Error('Follow-up status must be done or dismissed');
        if (status === 'dismissed' && !reason) throw new Error('A reason is required to dismiss a follow-up');
        const row = this.db.prepare('SELECT id, facility_id, status FROM follow_ups WHERE id = ?').get(id) as any;
        if (!row) throw new Error('Follow-up not found');
        this.assertSameFacility(row, 'Follow-up');
        if (row.status !== 'open') return { changes: 0 };
        const result = this.db.prepare(`
            UPDATE follow_ups SET status = ?, close_reason = ?, closed_by = ?, closed_at = CURRENT_TIMESTAMP
            WHERE id = ? AND status = 'open'
        `).run(status, reason || null, actingUserId ?? null, id);
        this.logAudit('UPDATE', 'follow_ups', id, actingUserId,
            status === 'done' ? 'Follow-up done' : `Follow-up dismissed: ${reason}`);
        return result;
    }

    private validateStartRetry(encounter: any, expected: {
        operation: 'begin' | 'next'; actingUserId: number; patientId?: number; queueEntryId?: number;
    }) {
        if (encounter.request_operation !== expected.operation || encounter.request_actor_id !== expected.actingUserId) {
            throw new Error('Start request key was already used by another operation or actor');
        }
        this.assertResponsiblePractitioner(encounter, expected.actingUserId);
        if (expected.patientId != null && encounter.request_patient_id !== expected.patientId) {
            throw new Error('Start request key belongs to another patient');
        }
        if (expected.queueEntryId != null && encounter.request_queue_entry_id !== expected.queueEntryId) {
            throw new Error('Start request key belongs to another queue entry');
        }
        const queue = this.db.prepare('SELECT * FROM patient_queue WHERE id = ?').get(encounter.queue_entry_id);
        if (encounter.status !== 'in-progress' || !queue || queue.patient_id !== encounter.patient_id || queue.status !== 'in-consult') {
            throw new Error('Start request key is stale');
        }
        return this.hydrateVisit(encounter);
    }

    /**
     * Resolves the attending practitioner for a new encounter (KB-1).
     * The doctor named on the record must be the acting user, unless the
     * acting user is an admin attributing to someone else with a recorded
     * reason. Callers pass input.doctorId + input.attributionReason through.
     */
    private resolveAttendingPractitioner(input: any, actingUserId: number) {
        const actor = Number(actingUserId);
        const targetDoctorId = Number(input?.doctorId || actor);
        const practitioner = this.getPractitioner(targetDoctorId);
        if (!practitioner) {
            throw new Error('Clinical authoring requires an active licensed practitioner');
        }
        let attributionReason = '';
        if (Number(practitioner.id) !== actor) {
            const actorRow = this.db.prepare('SELECT role FROM users WHERE id = ?').get(actor) as any;
            if (!actorRow || actorRow.role !== 'admin') {
                throw new Error('Consultations must be started under your own name. An admin can attribute this visit to another doctor with a reason.');
            }
            attributionReason = String(input?.attributionReason || '').trim();
            if (!attributionReason) {
                throw new Error('A reason is required to start a consultation under another doctor.');
            }
        }
        const licenseSnapshot = JSON.stringify({
            name: practitioner.name,
            license_number: practitioner.license_number || '',
            specialty: practitioner.specialty || ''
        });
        return { practitioner, licenseSnapshot, attributionReason };
    }

    private assertResponsiblePractitioner(encounter: any, actingUserId: number) {
        this.assertSameFacility(encounter, 'Encounter');
        const docId = Number(encounter.doctor_id);
        const authorId = Number(encounter.author_id);
        const actor = Number(actingUserId);
        if (docId !== actor && authorId !== actor) {
            throw new Error('Only the responsible practitioner can access this encounter');
        }
        const user = this.db.prepare('SELECT active FROM users WHERE id = ?').get(actor);
        if (user && !user.active) {
            throw new Error('User is deactivated');
        }
    }

    private getPractitioner(userId: number) {
        if (!userId) return null;
        const user = this.db.prepare('SELECT id, name, role, active, license_number, specialty FROM users WHERE id = ?').get(Number(userId));
        if (user?.role === 'doctor' && user?.active) {
            return user;
        }
        return null;
    }

    private isAllergyConflict(line: AllergyMedicine, activeAllergies: any[]): any | null {
        return activeAllergies.find((allergy) => medicineMatchesAllergy(line, allergy.substance)) || null;
    }

    assertPrescriptionAllergySafety(patientId: number, prescription: any[], overrideReason?: string | null) {
        if (!Array.isArray(prescription) || prescription.length === 0) return;
        const activeAllergies = this.db.prepare(
            "SELECT id, substance, reaction, severity FROM patient_allergies WHERE patient_id = ? AND status = 'active'"
        ).all(patientId) as any[];
        if (!activeAllergies?.length) return;

        for (const item of prescription) {
            const conflict = this.isAllergyConflict(item, activeAllergies);
            if (conflict && !overrideReason?.trim()) {
                throw new Error(`Prescription contains medication '${item.medicine || item.name}' conflicting with active allergy '${conflict.substance}'. An explicit override reason is required.`);
            }
        }
    }

    /**
     * `visit` is given when an earlier visit's prescription is corrected: its
     * course then counts from that visit's date, a finished course is not
     * added back, and a medicine a later visit prescribes is left to it.
     */
    private syncEncounterMedications(patientId: number, prescription: any[], actingUserId: number,
        visit?: { id: number; date: string }) {
        const today = new Date().toISOString().slice(0, 10);
        const later = visit ? this.db.prepare(`
            SELECT 1 FROM prescription_items i
            JOIN prescriptions p ON p.id = i.prescription_id
            JOIN visits v ON v.id = p.visit_id
            WHERE p.patient_id = ? AND p.status = 'active' AND LOWER(i.medicine) = LOWER(?)
              AND (v.date > ? OR (v.date = ? AND v.id > ?)) LIMIT 1
        `) : null;
        for (const med of prescription) {
            const medName = String(med.medicine || med.name || '').trim();
            if (!medName) continue;
            // Finite courses (KB-3) carry an end date derived from the
            // duration line, so acute therapy stops reading as current.
            const endDate = durationEndDate(visit?.date ?? today, med.duration);
            if (later?.get(patientId, medName, visit!.date, visit!.date, visit!.id)) continue;
            const existing = this.db.prepare(
                "SELECT id, dosage, frequency, end_date FROM patient_medications WHERE patient_id = ? AND LOWER(medicine_name) = LOWER(?) AND status = 'active'"
            ).get(patientId, medName) as any;
            if (!existing) {
                if (visit && endDate && endDate < today) continue;
                this.db.prepare(`
                    INSERT INTO patient_medications (
                        patient_id, medicine_name, dosage, frequency, status, start_date, end_date, recorded_at, recorder_id
                    ) VALUES (?, ?, ?, ?, 'active', CURRENT_DATE, ?, CURRENT_TIMESTAMP, ?)
                `).run(patientId, medName, med.dosage || '', med.frequency || '', endDate, actingUserId);
            } else {
                // Same medicine: refresh the active row so the safety context
                // shows the current dose, not a stale one. A freshly parsed
                // course end wins; otherwise the stored end date is kept.
                this.db.prepare(`
                    UPDATE patient_medications SET dosage = ?, frequency = ?, end_date = ? WHERE id = ?
                `).run(med.dosage || '', med.frequency || '', endDate ?? existing.end_date ?? null, existing.id);
            }
        }
        this.sweepExpiredMedications();
    }

    /**
     * Marks finite courses whose end date has passed as completed (KB-3).
     * Open-ended courses (no end date) are never touched. Runs after every
     * prescription sync and on the daily retention sweep.
     */
    sweepExpiredMedications() {
        return this.db.prepare(`
            UPDATE patient_medications
            SET status = 'completed'
            WHERE status = 'active'
              AND end_date IS NOT NULL AND TRIM(end_date) != ''
              AND DATE(end_date) < DATE('now')
        `).run();
    }

    // ------------------------------------------------------------------
    // Prescription orders (#20): numbered, versioned, never overwritten.
    // ------------------------------------------------------------------
    private rxNumber(rowId: number): string {
        return `RX-${String(100000 + Number(rowId)).padStart(6, '0')}`;
    }

    /** Checked, normalized lines, or an error naming every problem. */
    private finalizeOrThrow(lines: unknown): FinalRxLine[] {
        const { lines: final, issues } = finalizeRxLines(Array.isArray(lines) ? lines : []);
        if (issues.length > 0) throw new Error(`Prescription is incomplete. ${formatRxIssues(issues)}`);
        return final;
    }

    private insertPrescription(visit: any, lines: FinalRxLine[], requesterId: number,
        requesterSnapshot: string | null, replacesId: number | null, version: number): number {
        const result = this.db.prepare(`
            INSERT INTO prescriptions (visit_id, patient_id, requester_id, requester_snapshot, version, replaces_id)
            VALUES (?, ?, ?, ?, ?, ?)
        `).run(visit.id, visit.patient_id, requesterId, requesterSnapshot, version, replacesId);
        const id = Number(result.lastInsertRowid);
        this.db.prepare('UPDATE prescriptions SET rx_number = ? WHERE id = ?').run(this.rxNumber(id), id);
        const insertItem = this.db.prepare(`
            INSERT INTO prescription_items (
                prescription_id, line_no, medicine, medicine_id, generic_name, brand_name, free_text,
                form, dosage, route, frequency, duration, instruction, quantity, quantity_unit,
                quantity_derived, refills
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        lines.forEach((line, index) => insertItem.run(
            id, index + 1, line.medicine, line.medicine_id, line.generic_name, line.brand_name, line.free_text ? 1 : 0,
            line.form, line.dosage, line.route, line.frequency, line.duration, line.instruction, line.quantity,
            line.quantity_unit, line.quantity_derived ? 1 : 0, line.refills
        ));
        this.logAudit('PRESCRIPTION_ISSUE', 'prescriptions', id, requesterId,
            `Issued ${this.rxNumber(id)} v${version} for visit ${visit.id} (${lines.length} line${lines.length === 1 ? '' : 's'})`);
        return id;
    }

    private prescriptionItems(prescriptionId: number): FinalRxLine[] {
        const rows = this.db.prepare(`
            SELECT medicine, medicine_id, generic_name, brand_name, free_text, form, dosage, route,
                   frequency, duration, instruction, quantity, quantity_unit, quantity_derived, refills
            FROM prescription_items WHERE prescription_id = ? ORDER BY line_no
        `).all(prescriptionId) as any[];
        return rows.map((row) => ({
            ...row,
            instruction: row.instruction ?? '',
            free_text: !!row.free_text,
            quantity_derived: !!row.quantity_derived,
            refills: Number(row.refills || 0)
        }));
    }

    private activePrescription(visitId: number): any {
        return this.db.prepare("SELECT * FROM prescriptions WHERE visit_id = ? AND status = 'active'").get(visitId);
    }

    /**
     * Applies an edited prescription to a finished visit. Unchanged lines
     * are left alone; a change needs a reason and a licensed practitioner,
     * cancels the active version and issues the next one. Returns the lines
     * to store on the visit, or null when nothing changed.
     */
    private correctPrescription(visit: any, submitted: unknown[], reason: unknown, actingUserId?: number): FinalRxLine[] | null {
        const active = this.activePrescription(visit.id);
        if (!active) {
            // Visits from before orders existed: only a real change is checked.
            if (rxLinesKey(submitted as any[]) === rxLinesKey(this.safeParseJson(visit.prescription_json, []))) return null;
        }
        const lines = this.finalizeOrThrow(submitted);
        const previous = active ? this.prescriptionItems(active.id) : [];
        if (active && sameRxOrder(previous, lines)) return null;
        if (!active && lines.length === 0) return lines;

        const why = String(reason || '').trim();
        if (!why) throw new Error('A reason is required to change a prescription on a finished visit.');
        const corrector = this.getPractitioner(Number(actingUserId));
        if (!corrector) throw new Error('Only a licensed practitioner can change a prescription.');
        if (active) {
            this.endActivePrescription(visit.id, 'cancelled', `Corrected: ${why}`, actingUserId, lines);
        }
        if (lines.length > 0) {
            const snapshot = JSON.stringify({
                name: corrector.name,
                license_number: corrector.license_number || '',
                specialty: corrector.specialty || ''
            });
            this.insertPrescription(visit, lines, corrector.id, snapshot, active?.id ?? null, (active?.version ?? 0) + 1);
            // Lines left as they were keep whatever has happened to them since.
            const unchanged = (line: FinalRxLine) => previous.some((old) => sameRxOrder([old], [line]));
            this.syncEncounterMedications(visit.patient_id, lines.filter((line) => !unchanged(line)),
                Number(actingUserId), visit);
        }
        this.logAudit('PRESCRIPTION_CORRECT', 'visits', visit.id, actingUserId, `Prescription changed: ${why}`);
        return lines;
    }

    /**
     * Ends the visit's active order. Medicines it listed stop reading as
     * current unless the replacement lines or another active order still
     * prescribe them.
     */
    private endActivePrescription(visitId: number, status: 'cancelled' | 'entered-in-error', reason: string,
        actingUserId?: number, replacementLines: FinalRxLine[] = []) {
        const active = this.activePrescription(visitId);
        if (!active) return null;
        this.db.prepare(`
            UPDATE prescriptions SET status = ?, status_reason = ?, status_changed_at = CURRENT_TIMESTAMP,
                status_changed_by = ? WHERE id = ? AND status = 'active'
        `).run(status, reason, actingUserId ?? null, active.id);
        const kept = new Set(replacementLines.map((line) => line.medicine.toLowerCase()));
        const stillActive = this.db.prepare(`
            SELECT 1 FROM prescription_items i JOIN prescriptions p ON p.id = i.prescription_id
            WHERE p.patient_id = ? AND p.status = 'active' AND LOWER(i.medicine) = LOWER(?) LIMIT 1
        `);
        const stop = this.db.prepare(`
            UPDATE patient_medications SET status = 'stopped', end_date = COALESCE(end_date, CURRENT_DATE)
            WHERE patient_id = ? AND LOWER(medicine_name) = LOWER(?) AND status = 'active'
        `);
        for (const line of this.prescriptionItems(active.id)) {
            if (kept.has(line.medicine.toLowerCase())) continue;
            if (stillActive.get(active.patient_id, line.medicine)) continue;
            stop.run(active.patient_id, line.medicine);
        }
        return active;
    }

    /** Every version of a visit's prescription, newest first, with its lines and print count. */
    getVisitPrescriptions(visitId: number) {
        const rows = this.db.prepare(`
            SELECT p.*, r.rx_number AS replaces_rx_number,
                   (SELECT COUNT(*) FROM prescription_prints pp WHERE pp.prescription_id = p.id) AS print_count
            FROM prescriptions p LEFT JOIN prescriptions r ON r.id = p.replaces_id
            WHERE p.visit_id = ? ORDER BY p.version DESC, p.id DESC
        `).all(Number(visitId)) as any[];
        return rows.map((row) => ({
            ...row,
            requester: this.safeParseJson(row.requester_snapshot, null),
            items: this.prescriptionItems(row.id)
        }));
    }

    /** Cancels a visit's active order with a reason; the visit keeps no current lines. */
    cancelPrescription(input: any, actingUserId?: number) {
        const visitId = Number(input?.visitId);
        const reason = String(input?.reason || '').trim();
        if (!Number.isInteger(visitId) || visitId <= 0) throw new Error('Valid visit id is required.');
        if (!reason) throw new Error('A reason is required to cancel a prescription.');
        this.assertSameFacility(this.db.prepare('SELECT facility_id FROM visits WHERE id = ?').get(visitId), 'Visit');
        const cancel = this.db.transaction(() => {
            const ended = this.endActivePrescription(visitId, 'cancelled', reason, actingUserId);
            if (!ended) throw new Error('This visit has no active prescription.');
            this.db.prepare("UPDATE visits SET prescription_json = '[]' WHERE id = ?").run(visitId);
            this.logAudit('PRESCRIPTION_CANCEL', 'prescriptions', ended.id, actingUserId, `Cancelled ${ended.rx_number}: ${reason}`);
            return ended.id;
        });
        cancel.immediate();
        return this.getVisitPrescriptions(visitId);
    }

    /**
     * Records a print of the visit's active order and returns what goes on
     * the paper, from the stored order rather than the screen. Every copy
     * after the first is numbered so a duplicate reads as one.
     */
    recordPrescriptionPrint(input: any, actingUserId?: number) {
        const visitId = Number(input?.visitId ?? input);
        if (!Number.isInteger(visitId) || visitId <= 0) throw new Error('Valid visit id is required.');
        const record = this.db.transaction(() => {
            const order = this.activePrescription(visitId);
            if (!order) throw new Error('This visit has no active prescription to print.');
            const visit = this.db.prepare('SELECT id, date, diagnosis, facility_id FROM visits WHERE id = ?').get(visitId) as any;
            const patient = this.db.prepare('SELECT id, name, age, gender, mobile, mrn FROM patients WHERE id = ?')
                .get(order.patient_id) as any;
            const requester = this.db.prepare('SELECT abdm_hpr_id FROM users WHERE id = ?').get(order.requester_id) as any;
            const settings = this.settingsView(['clinic_name', 'abdm_hfr_id'], visit?.facility_id) as any;
            const replaces = order.replaces_id
                ? (this.db.prepare('SELECT rx_number FROM prescriptions WHERE id = ?').get(order.replaces_id) as any)?.rx_number
                : null;
            const copy = Number((this.db.prepare('SELECT COUNT(*) AS n FROM prescription_prints WHERE prescription_id = ?')
                .get(order.id) as any).n) + 1;
            const snapshot = {
                rx_number: order.rx_number,
                version: order.version,
                replaces_rx_number: replaces,
                status: order.status,
                intent: order.intent,
                authored_at: order.authored_at,
                copy_number: copy,
                clinic: { name: settings?.clinic_name || '', hfr_id: settings?.abdm_hfr_id || '' },
                requester: { ...this.safeParseJson(order.requester_snapshot, {}), hpr_id: requester?.abdm_hpr_id || '' },
                patient: {
                    name: patient?.name || '', age: patient?.age ?? null, gender: patient?.gender || '',
                    mobile: patient?.mobile || '', mrn: patient?.mrn || ''
                },
                visit: { id: visit?.id, date: visit?.date, diagnosis: visit?.diagnosis || '' },
                items: this.prescriptionItems(order.id)
            };
            const printed = this.db.prepare(`
                INSERT INTO prescription_prints (prescription_id, copy_number, printed_by, snapshot_json) VALUES (?, ?, ?, ?)
            `).run(order.id, copy, actingUserId ?? null, JSON.stringify(snapshot));
            this.logAudit('PRESCRIPTION_PRINT', 'prescriptions', order.id, actingUserId,
                `Printed ${order.rx_number} copy ${copy}`);
            const row = this.db.prepare('SELECT printed_at FROM prescription_prints WHERE id = ?').get(printed.lastInsertRowid) as any;
            return { ...snapshot, printed_at: row?.printed_at };
        });
        return record.immediate();
    }

    private getExactEncounterQueue(encounter: any, allowedStatuses: string[], errorMessage: string) {
        const queue = encounter.queue_entry_id
            ? this.db.prepare('SELECT * FROM patient_queue WHERE id = ?').get(encounter.queue_entry_id)
            : null;
        if (!queue || queue.patient_id !== encounter.patient_id || !allowedStatuses.includes(queue.status)) {
            throw new Error(errorMessage);
        }
        return queue;
    }

    private getStartRequest(requestId: string) {
        return this.db.prepare(`
            SELECT r.operation AS request_operation, r.actor_id AS request_actor_id,
                   r.patient_id AS request_patient_id, r.queue_entry_id AS request_queue_entry_id,
                   v.*
            FROM encounter_requests r
            JOIN visits v ON v.id = r.encounter_id
            WHERE r.request_id = ?
        `).get(requestId);
    }

    private recordStartRequest(requestId: string, operation: 'begin' | 'next', encounterId: number,
        patientId: number, queueEntryId: number, actingUserId: number) {
        this.db.prepare(`
            INSERT INTO encounter_requests (
                request_id, operation, encounter_id, patient_id, queue_entry_id, actor_id
            ) VALUES (?, ?, ?, ?, ?, ?)
        `).run(requestId, operation, encounterId, patientId, queueEntryId, actingUserId);
    }

    private getEncounterById(id: number) {
        const row = this.db.prepare('SELECT * FROM visits WHERE id = ?').get(id);
        if (!row) throw new Error('Encounter not found');
        return this.hydrateVisit(row);
    }

    private hydrateVisit(row: any) {
        let followUp: any = null;
        try {
            followUp = row?.id ? this.db.prepare('SELECT due_date, status FROM follow_ups WHERE visit_id = ?').get(row.id) : null;
        } catch { /* pre-v58 schema */ }
        let investigations: any[] = [];
        try {
            investigations = row?.id
                ? this.db.prepare("SELECT test_code AS code, test_name AS name, status FROM lab_orders WHERE visit_id = ? AND status != 'cancelled' ORDER BY id").all(row.id) as any[]
                : [];
        } catch { /* pre-v59 schema */ }
        return {
            ...row,
            investigations: Array.isArray(investigations) ? investigations : [],
            follow_up_date: followUp?.due_date ?? null,
            follow_up_status: followUp?.status ?? null,
            prescription: row.prescription_json ? JSON.parse(row.prescription_json) : [],
            doctor_license: this.safeParseJson(row.doctor_license_snapshot, null)
        };
    }



    private safeParseJson(json: string | null | undefined, fallback: any): any {
        if (!json) return fallback;
        try {
            return JSON.parse(json);
        } catch {
            return fallback;
        }
    }

    private linkPreConsultationVitals(queueEntryId: number, encounterId: number): void {
        this.db.prepare(`
            UPDATE vitals
            SET visit_id = ?
            WHERE queue_entry_id = ? AND visit_id IS NULL
        `).run(encounterId, queueEntryId);
    }

    private hydrateVital(row: any): any {
        if (!row) return null;
        return {
            ...row,
            units: this.safeParseJson(row.units_json, DEFAULT_VITAL_UNITS)
        };
    }

    private resolveVitalsContext(vitals: any, patientId: number): { visitId: number | null; queueEntryId: number | null } {
        let visitId = vitals.visit_id ? Number(vitals.visit_id) : null;
        let queueEntryId = vitals.queue_entry_id ? Number(vitals.queue_entry_id) : null;

        if (visitId) {
            const v = this.db.prepare('SELECT id, patient_id, queue_entry_id FROM visits WHERE id = ?').get(visitId) as any;
            if (v && Number(v.patient_id) !== patientId) {
                throw new Error(`Cross-patient violation: visit #${visitId} belongs to patient ${v.patient_id}, not ${patientId}`);
            }
            if (v && !queueEntryId && v.queue_entry_id) {
                queueEntryId = Number(v.queue_entry_id);
            }
        }

        if (queueEntryId) {
            const q = this.db.prepare('SELECT id, patient_id FROM patient_queue WHERE id = ?').get(queueEntryId) as any;
            if (q && Number(q.patient_id) !== patientId) {
                throw new Error(`Cross-patient violation: queue entry #${queueEntryId} belongs to patient ${q.patient_id}, not ${patientId}`);
            }
        }

        if (!visitId && queueEntryId) {
            const active = this.db.prepare("SELECT id FROM visits WHERE queue_entry_id = ? AND status = 'in-progress'").get(queueEntryId) as any;
            if (active) visitId = Number(active.id);
        } else if (!visitId && !queueEntryId) {
            const active = this.db.prepare("SELECT id, queue_entry_id FROM visits WHERE patient_id = ? AND status = 'in-progress'").get(patientId) as any;
            if (active) {
                visitId = Number(active.id);
                queueEntryId = active.queue_entry_id ? Number(active.queue_entry_id) : null;
            } else {
                const waiting = this.db.prepare("SELECT id FROM patient_queue WHERE patient_id = ? AND status = 'waiting' ORDER BY id DESC LIMIT 1").get(patientId) as any;
                if (waiting) queueEntryId = Number(waiting.id);
            }
        }
        return { visitId, queueEntryId };
    }

    private findExistingDuplicateVital(vitals: any, patientId: number, visitId: number | null, queueEntryId: number | null): any {
        if (vitals.client_request_id) {
            const byReq = this.db.prepare('SELECT * FROM vitals WHERE client_request_id = ?').get(String(vitals.client_request_id).trim());
            if (byReq) return this.hydrateVital(byReq);
        }

        // A correction is deliberate, however soon it follows the first save.
        if (vitals.replaces_id || vitals.id) return null;

        // Only an identical reading is a double submit: every measurement counts.
        const fields = ['height', 'weight', 'temperature', 'systolic_bp', 'diastolic_bp', 'pulse', 'respiratory_rate', 'spo2'];
        const candidate = this.db.prepare(`
            SELECT * FROM vitals
            WHERE patient_id = ?
              AND COALESCE(queue_entry_id, 0) = COALESCE(?, 0)
              AND COALESCE(visit_id, 0) = COALESCE(?, 0)
              ${fields.map((field) => `AND COALESCE(${field}, -1) = ?`).join(' ')}
              AND status = 'final'
              AND datetime(recorded_at) >= datetime('now', '-5 seconds')
            ORDER BY id DESC LIMIT 1
        `).get(patientId, queueEntryId, visitId,
            ...fields.map((field) => vitals[field] != null ? Number(vitals[field]) : -1));

        return candidate ? this.hydrateVital(candidate) : null;
    }

    private saveAmendedVital(
        vitals: any,
        originalId: number,
        patientId: number,
        visitId: number | null,
        queueEntryId: number | null,
        unitsJson: string,
        actingUserId?: number
    ): any {
        const original = this.db.prepare('SELECT * FROM vitals WHERE id = ?').get(originalId) as any;
        if (!original) {
            throw new Error(`Original vitals observation #${originalId} not found to amend`);
        }
        if (Number(original.patient_id) !== Number(patientId)) {
            throw new Error(`Cross-patient violation: original vitals #${originalId} belongs to patient ${original.patient_id}, not ${patientId}`);
        }

        const effectiveTime = vitals.effective_time || original.effective_time || new Date().toISOString();
        const finalVisitId = visitId || original.visit_id || null;
        const finalQueueEntryId = queueEntryId || original.queue_entry_id || null;
        const performerId = actingUserId || vitals.performer_id || original.performer_id || null;
        const amendmentReason = vitals.amendment_reason || 'Clinical correction';
        const clientRequestId = vitals.client_request_id || null;

        const runTx = this.db.transaction(() => {
            this.db.prepare("UPDATE vitals SET status = 'amended' WHERE id = ?").run(original.id);
            return this.db.prepare(`
                INSERT INTO vitals (
                    visit_id, patient_id, queue_entry_id,
                    height, weight, bmi, temperature, systolic_bp, diastolic_bp, pulse, respiratory_rate, spo2,
                    effective_time, recorded_at, performer_id, status, units_json,
                    replaces_id, amendment_reason, client_request_id
                ) VALUES (
                    ?, ?, ?,
                    ?, ?, ?, ?, ?, ?, ?, ?, ?,
                    ?, CURRENT_TIMESTAMP, ?, 'amended', ?,
                    ?, ?, ?
                )
            `).run(
                finalVisitId, patientId, finalQueueEntryId,
                vitals.height ?? null, vitals.weight ?? null, vitals.bmi ?? null, vitals.temperature ?? null,
                vitals.systolic_bp ?? null, vitals.diastolic_bp ?? null, vitals.pulse ?? null,
                vitals.respiratory_rate ?? null, vitals.spo2 ?? null,
                effectiveTime, performerId, unitsJson,
                original.id,
                amendmentReason,
                clientRequestId
            );
        });

        const result = runTx.immediate();

        this.logAudit('VITALS_AMEND', 'vitals', result.lastInsertRowid, actingUserId, `Amended vitals observation ${original.id}`);
        const inserted = this.db.prepare('SELECT * FROM vitals WHERE id = ?').get(Number(result.lastInsertRowid));
        return this.hydrateVital(inserted);
    }

    private insertNewVital(
        vitals: any,
        patientId: number,
        visitId: number | null,
        queueEntryId: number | null,
        unitsJson: string,
        actingUserId?: number
    ): any {
        const effectiveTime = vitals.effective_time || new Date().toISOString();
        const status = vitals.status || 'final';
        const performerId = actingUserId || vitals.performer_id || null;

        const result = this.db.prepare(`
            INSERT INTO vitals (
                visit_id, patient_id, queue_entry_id,
                height, weight, bmi, temperature, systolic_bp, diastolic_bp, pulse, respiratory_rate, spo2,
                effective_time, recorded_at, performer_id, status, units_json, client_request_id
            ) VALUES (
                ?, ?, ?,
                ?, ?, ?, ?, ?, ?, ?, ?, ?,
                ?, CURRENT_TIMESTAMP, ?, ?, ?, ?
            )
        `).run(
            visitId, patientId, queueEntryId,
            vitals.height ?? null, vitals.weight ?? null, vitals.bmi ?? null, vitals.temperature ?? null,
            vitals.systolic_bp ?? null, vitals.diastolic_bp ?? null, vitals.pulse ?? null,
            vitals.respiratory_rate ?? null, vitals.spo2 ?? null,
            effectiveTime, performerId, status, unitsJson,
            vitals.client_request_id || null
        );

        this.logAudit('VITALS_RECORD', 'vitals', result.lastInsertRowid, actingUserId, 'Recorded new vitals observation');
        const inserted = this.db.prepare('SELECT * FROM vitals WHERE id = ?').get(Number(result.lastInsertRowid));
        return this.hydrateVital(inserted);
    }

    // Vitals
    saveVitals(vitals: any, actingUserId?: number) {
        assertValidVitals(vitals);

        const patientId = Number(vitals.patient_id);
        if (!Number.isInteger(patientId) || patientId <= 0) {
            throw new Error('patient_id is required');
        }

        const { visitId, queueEntryId } = this.resolveVitalsContext(vitals, patientId);

        const duplicate = this.findExistingDuplicateVital(vitals, patientId, visitId, queueEntryId);
        if (duplicate) return duplicate;

        const unitsJson = JSON.stringify(vitals.units || DEFAULT_VITAL_UNITS);
        const originalId = vitals.replaces_id || vitals.id;

        if (originalId) {
            return this.saveAmendedVital(vitals, Number(originalId), patientId, visitId, queueEntryId, unitsJson, actingUserId);
        }
        return this.insertNewVital(vitals, patientId, visitId, queueEntryId, unitsJson, actingUserId);
    }

    getVitals(patientId: number) {
        const row = this.db.prepare(`
            SELECT vit.*, u.name as performer_name
            FROM vitals vit
            LEFT JOIN users u ON u.id = vit.performer_id
            WHERE vit.patient_id = ? AND vit.status != 'entered-in-error'
              AND NOT EXISTS (SELECT 1 FROM visits ev WHERE ev.id = vit.visit_id AND ev.status = 'entered-in-error')
              -- A corrected reading is replaced, whatever time the correction carries.
              AND NOT EXISTS (SELECT 1 FROM vitals newer WHERE newer.replaces_id = vit.id AND newer.status != 'entered-in-error')
            ORDER BY vit.effective_time DESC, vit.id DESC LIMIT 1
        `).get(Number(patientId));
        return row ? this.hydrateVital(row) : null;
    }

    getEncounterVitals(encounterId: number) {
        const row = this.db.prepare(`
            SELECT vit.*, u.name as performer_name
            FROM vitals vit
            LEFT JOIN users u ON u.id = vit.performer_id
            WHERE (vit.visit_id = ? OR (vit.queue_entry_id = (SELECT queue_entry_id FROM visits WHERE id = ?) AND vit.queue_entry_id IS NOT NULL))
              AND vit.status != 'entered-in-error'
            ORDER BY vit.recorded_at DESC, vit.id DESC LIMIT 1
        `).get(Number(encounterId), Number(encounterId));
        return row ? this.hydrateVital(row) : null;
    }

    getVitalsHistory(patientId: number, visitId?: number) {
        let sql = `
            SELECT vit.*, u.name as performer_name
            FROM vitals vit
            LEFT JOIN users u ON u.id = vit.performer_id
            WHERE vit.patient_id = ?
        `;
        const params: any[] = [Number(patientId)];
        if (visitId) {
            sql += ' AND (vit.visit_id = ? OR (vit.queue_entry_id = (SELECT queue_entry_id FROM visits WHERE id = ?) AND vit.queue_entry_id IS NOT NULL))';
            params.push(Number(visitId), Number(visitId));
        }
        sql += ' ORDER BY vit.recorded_at DESC, vit.id DESC';
        const rows = this.db.prepare(sql).all(...params);
        return rows.map((r: any) => this.hydrateVital(r));
    }


    // Queue Management
    getQueue() {
        const rows = this.db.prepare(`
            SELECT q.id, q.patient_id, q.status, q.priority, q.urgency, q.triage_notes,
                   q.triage_assessor_id, q.triaged_at, q.check_in_time, q.token_no, q.token_date,
                   p.name as patient_name, p.gender, p.age, p.mobile,
                   u.name as triage_assessor_name,
                   active.id as active_encounter_id
            FROM patient_queue q
            JOIN patients p ON q.patient_id = p.id
            LEFT JOIN users u ON q.triage_assessor_id = u.id
            LEFT JOIN visits active ON active.queue_entry_id = q.id AND active.status = 'in-progress'
            WHERE q.status NOT IN ('completed', 'removed') AND q.facility_id = ?
            ORDER BY q.priority DESC, q.check_in_time ASC, q.id ASC
        `).all(this.facilityId()) as any[];

        return rows.map(q => {
            // Prefer the observation linked to this exact queue episode; fall
            // back to today's measurement only when none exists. Invalidated
            // (entered-in-error) observations never drive queue alerts.
            const linked = this.db.prepare(`
                SELECT systolic_bp, diastolic_bp, pulse, temperature, respiratory_rate, spo2, bmi, status, units_json
                FROM vitals
                WHERE queue_entry_id = ? AND status != 'entered-in-error'
                ORDER BY id DESC LIMIT 1
            `).get(q.id) as any;
            const vitals = linked ?? this.db.prepare(`
                SELECT systolic_bp, diastolic_bp, pulse, temperature, respiratory_rate, spo2, bmi, status, units_json
                FROM vitals
                WHERE patient_id = ? AND date(effective_time) = date('now') AND status != 'entered-in-error'
                  AND NOT EXISTS (SELECT 1 FROM visits ev WHERE ev.id = vitals.visit_id AND ev.status = 'entered-in-error')
                ORDER BY id DESC LIMIT 1
            `).get(q.patient_id) as any;

            const evaluated = evaluateVitalsAbnormalities(vitals ? {
                ...vitals,
                units: this.safeParseJson(vitals.units_json, DEFAULT_VITAL_UNITS)
            } : undefined);
            return {
                ...q,
                urgency: q.urgency || this.priorityToUrgency(q.priority),
                has_abnormal_vitals: evaluated.hasAbnormal,
                vitals_alerts: evaluated.alerts
            };
        });
    }

    /**
     * Home-page queue board for the clinic-local day: who is with the doctor
     * now, who is next, and which token numbers are done. Live entries left
     * over from an earlier day stay on the board until they are seen.
     * Carries names and token numbers only, never clinical data.
     */
    getQueueBoard() {
        const date = localDateISO();
        const rows = this.db.prepare(`
            SELECT q.id, q.token_no, q.token_date, q.status, q.priority, q.urgency, q.check_in_time,
                   p.name AS patient_name,
                   a.id AS appointment_id, a.time AS appointment_time,
                   v.completed_at, v.started_at, d.name AS doctor_name
            FROM patient_queue q
            JOIN patients p ON p.id = q.patient_id
            LEFT JOIN appointments a ON a.queue_entry_id = q.id
            LEFT JOIN visits v ON v.id = (
                SELECT v2.id FROM visits v2 WHERE v2.queue_entry_id = q.id ORDER BY v2.id DESC LIMIT 1)
            LEFT JOIN users d ON d.id = v.doctor_id
            WHERE q.facility_id = ?
              AND (q.status IN ('waiting', 'in-consult')
                   OR (q.status = 'completed' AND q.token_date = ?))
            ORDER BY q.priority DESC, q.check_in_time ASC, q.id ASC
        `).all(this.facilityId(), date) as any[];
        const entry = (r: any) => ({
            id: r.id,
            tokenNo: r.token_no ?? null,
            tokenDate: r.token_date ?? null,
            status: r.status,
            urgency: r.urgency || this.priorityToUrgency(r.priority),
            patientName: r.patient_name,
            appointmentId: r.appointment_id ?? null,
            appointmentTime: r.appointment_time ?? null,
            checkInTime: r.check_in_time,
            startedAt: r.started_at ?? null,
            completedAt: r.completed_at ?? null,
            doctorName: r.doctor_name ?? null
        });
        const byToken = (x: any, y: any) => (x.tokenNo ?? 0) - (y.tokenNo ?? 0);
        const current = rows.filter((r) => r.status === 'in-consult').map(entry);
        const waiting = rows.filter((r) => r.status === 'waiting').map(entry);
        const completed = rows.filter((r) => r.status === 'completed').map(entry).sort(byToken);
        const issued = this.db.prepare(
            'SELECT COUNT(*) AS n FROM patient_queue WHERE facility_id = ? AND token_date = ?'
        ).get(this.facilityId(), date) as any;
        return { date, current, waiting, completed, issued: Number(issued?.n || 0) };
    }

    /**
     * Consultations completed for one clinic-local day, by token number:
     * the queue entries issued that day whose consultation finished.
     */
    getQueueHistory(date?: string) {
        const day = String(date || '').slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('Pick a date to see its history.');
        const rows = this.db.prepare(`
            SELECT q.id, q.token_no, q.check_in_time, q.urgency, q.priority,
                   p.id AS patient_id, p.name AS patient_name,
                   a.id AS appointment_id, a.time AS appointment_time,
                   v.id AS visit_id, v.started_at, v.completed_at, d.name AS doctor_name
            FROM patient_queue q
            JOIN patients p ON p.id = q.patient_id
            LEFT JOIN appointments a ON a.queue_entry_id = q.id
            LEFT JOIN visits v ON v.id = (
                SELECT v2.id FROM visits v2 WHERE v2.queue_entry_id = q.id ORDER BY v2.id DESC LIMIT 1)
            LEFT JOIN users d ON d.id = v.doctor_id
            WHERE q.facility_id = ? AND q.token_date = ? AND q.status = 'completed'
            ORDER BY q.token_no ASC, q.id ASC
        `).all(this.facilityId(), day) as any[];
        const issued = this.db.prepare(
            'SELECT COUNT(*) AS n FROM patient_queue WHERE facility_id = ? AND token_date = ?'
        ).get(this.facilityId(), day) as any;
        return {
            date: day,
            issued: Number(issued?.n || 0),
            completed: rows.map((r) => ({
                id: r.id,
                tokenNo: r.token_no ?? null,
                patientId: r.patient_id,
                patientName: r.patient_name,
                urgency: r.urgency || this.priorityToUrgency(r.priority),
                appointmentId: r.appointment_id ?? null,
                appointmentTime: r.appointment_time ?? null,
                visitId: r.visit_id ?? null,
                checkInTime: r.check_in_time,
                startedAt: r.started_at ?? null,
                completedAt: r.completed_at ?? null,
                doctorName: r.doctor_name ?? null
            }))
        };
    }

    /** A department of the current facility, or null for its General OPD. */
    private departmentFor(value: unknown): number | null {
        if (value === null || value === undefined || value === '') return null;
        const id = Number(value);
        const row = Number.isInteger(id) && id > 0
            ? this.db.prepare('SELECT id FROM departments WHERE id = ? AND facility_id = ? AND active = 1').get(id, this.facilityId())
            : null;
        if (!row) throw new Error('Unknown department for this facility.');
        return id;
    }

    private normalizeUrgency(value: unknown): string {
        const normalized = String(value ?? 'routine').toLowerCase();
        if (!['immediate', 'urgent', 'priority', 'routine'].includes(normalized)) {
            throw new Error(`Unknown urgency tier: ${String(value)}`);
        }
        return normalized;
    }

    urgencyToPriority(urgency: string): number {        switch (urgency?.toLowerCase()) {
            case 'immediate': return 4;
            case 'urgent': return 3;
            case 'priority': return 2;
            case 'routine':
            default:
                return 1;
        }
    }

    priorityToUrgency(priority: number): string {
        switch (Number(priority)) {
            case 4: return 'immediate';
            case 3: return 'urgent';
            case 2: return 'priority';
            case 1:
            default:
                return 'routine';
        }
    }

    addToQueue(patientId: number, priorityOrOptions: any = 1, actingUserId?: number, urgencyInput?: string, triageNotesInput?: string) {
        // Check if already in queue
        const facilityId = this.facilityId();
        // Only an open entry blocks a new check-in: completed and removed
        // (KB-2 terminal) rows are history, so a patient sent away by mistake
        // can be queued again.
        const existing = this.db.prepare("SELECT id FROM patient_queue WHERE patient_id = ? AND status NOT IN ('completed', 'removed') AND facility_id = ?")
            .get(patientId, facilityId);
        if (existing) throw new Error('Patient already in queue');
        const departmentId = this.departmentFor(
            typeof priorityOrOptions === 'object' && priorityOrOptions !== null ? priorityOrOptions.department_id : null);

        let priority: number;
        let urgency: string;
        let triageNotes: string;

        if (typeof priorityOrOptions === 'object' && priorityOrOptions !== null) {
            urgency = priorityOrOptions.urgency || (priorityOrOptions.priority ? this.priorityToUrgency(priorityOrOptions.priority) : 'routine');
            priority = Number(priorityOrOptions.priority) || this.urgencyToPriority(urgency);
            triageNotes = priorityOrOptions.triage_notes || '';
        } else {
            priority = Number(priorityOrOptions || 1);
            urgency = urgencyInput || this.priorityToUrgency(priority);
            triageNotes = triageNotesInput || '';
        }
        urgency = this.normalizeUrgency(urgency);

        const assessorId = actingUserId ? Number(actingUserId) : null;
        // Daily token: numbering starts at 1 each clinic-local day in each
        // facility. better-sqlite3 is synchronous, so read-then-insert cannot
        // interleave; the unique index backs that up.
        const tokenDate = localDateISO();
        const tokenNo = this.nextToken(facilityId, tokenDate);
        const result = this.db.prepare('INSERT INTO patient_queue (patient_id, priority, facility_id, department_id, token_no, token_date) VALUES (?, ?, ?, ?, ?, ?)')
            .run(patientId, priority, facilityId, departmentId, tokenNo, tokenDate);
        const queueId = Number(result.lastInsertRowid);

        try {
            this.db.prepare(`
                UPDATE patient_queue
                SET urgency = ?, triage_notes = ?, triage_assessor_id = ?, triaged_at = CURRENT_TIMESTAMP
                WHERE id = ?
            `).run(urgency, triageNotes, assessorId, queueId);

            this.db.prepare(`
                INSERT INTO queue_triage_history (
                    queue_id, previous_priority, new_priority, urgency_label, reason, changed_by
                ) VALUES (?, ?, ?, ?, ?, ?)
            `).run(queueId, priority, priority, urgency, triageNotes || 'Initial triage at check-in', assessorId || 1);
        } catch {
            // Silently ignore if running with partial mocks or pre-v11 tables
        }

        this.logAudit('INSERT', 'patient_queue', queueId, actingUserId, `Added patient ${patientId} to queue as token #${tokenNo} with urgency ${urgency}`);
        return Object.assign(result, { tokenNo, tokenDate });
    }

    reassessQueueTriage(queueId: number, newUrgency: string, reason: string, actingUserId?: number) {
        if (!queueId) throw new Error('queueId is required');
        if (!newUrgency) throw new Error('newUrgency is required');
        if (!reason?.trim()) throw new Error('A clinical reason is required for triage reassessment');

        const queue = this.db.prepare('SELECT * FROM patient_queue WHERE id = ?').get(queueId) as any;
        if (!queue) throw new Error('Queue entry not found');
        this.assertSameFacility(queue, 'Queue entry');
        if (queue.status === 'completed') throw new Error('Cannot reassess triage for completed queue entry');

        const normalizedUrgency = this.normalizeUrgency(newUrgency);
        const newPriority = this.urgencyToPriority(normalizedUrgency);
        const assessorId = actingUserId ? Number(actingUserId) : 1;

        const reassess = this.db.transaction(() => {
            this.db.prepare(`
                INSERT INTO queue_triage_history (
                    queue_id, previous_priority, new_priority, urgency_label, reason, changed_by
                ) VALUES (?, ?, ?, ?, ?, ?)
            `).run(queue.id, queue.priority, newPriority, normalizedUrgency, reason.trim(), assessorId);

            this.db.prepare(`
                UPDATE patient_queue
                SET urgency = ?, priority = ?, triage_notes = ?, triage_assessor_id = ?, triaged_at = CURRENT_TIMESTAMP
                WHERE id = ?
            `).run(normalizedUrgency, newPriority, reason.trim(), assessorId, queue.id);

            this.logAudit('TRIAGE_REASSESS', 'patient_queue', queue.id, actingUserId, `Reassessed triage urgency from ${queue.urgency} to ${normalizedUrgency}: ${reason}`);
            return this.db.prepare('SELECT * FROM patient_queue WHERE id = ?').get(queue.id);
        });

        return reassess.immediate();
    }

    getQueueTriageHistory(queueId: number) {
        return this.db.prepare(`
            SELECT h.id, h.queue_id, h.previous_priority, h.new_priority,
                   h.urgency_label as new_urgency,
                   h.urgency_label,
                   h.reason,
                   h.changed_by,
                   h.changed_at as created_at,
                   u.name as assessor_name
            FROM queue_triage_history h
            LEFT JOIN users u ON h.changed_by = u.id
            WHERE h.queue_id = ?
            ORDER BY h.changed_at DESC, h.id DESC
        `).all(queueId);
    }

    // Allergies Management
    getAllergies(patientId: number) {
        return this.db.prepare(`
            SELECT a.*, u.name as recorder_name
            FROM patient_allergies a
            LEFT JOIN users u ON a.recorder_id = u.id
            WHERE a.patient_id = ?
            ORDER BY CASE WHEN a.status = 'active' THEN 0 ELSE 1 END,
                     CASE a.severity
                         WHEN 'life-threatening' THEN 1
                         WHEN 'severe' THEN 2
                         WHEN 'moderate' THEN 3
                         ELSE 4
                     END,
                     a.id DESC
        `).all(Number(patientId));
    }
    private resolveActorId(actingUserId?: number, fallbackId?: number | string | null): number | null {
        if (actingUserId) return Number(actingUserId);
        if (fallbackId) return Number(fallbackId);
        return null;
    }

    saveAllergy(allergy: any, actingUserId?: number) {
        if (!allergy) throw new Error('Allergy data is required');
        const patientId = Number(allergy.patient_id);
        if (!patientId) throw new Error('patient_id is required');
        const substance = String(allergy.substance || '').trim();
        if (!substance) throw new Error('substance is required');

        const verificationStatus = allergy.verification_status || 'confirmed';
        const criticality = allergy.criticality || 'low';
        const severity = allergy.severity || 'moderate';
        const status = allergy.status || 'active';
        const reaction = allergy.reaction || '';
        const notes = allergy.notes || '';
        const userId = this.resolveActorId(actingUserId, allergy.recorder_id);

        if (allergy.id) {
            this.db.prepare(`
                UPDATE patient_allergies
                SET substance = ?, verification_status = ?, criticality = ?, severity = ?, reaction = ?, status = ?, notes = ?
                WHERE id = ? AND patient_id = ?
            `).run(substance, verificationStatus, criticality, severity, reaction, status, notes, allergy.id, patientId);
            this.logAudit('UPDATE', 'patient_allergies', allergy.id, userId, `Updated allergy ${substance}`);
            return this.db.prepare('SELECT * FROM patient_allergies WHERE id = ?').get(allergy.id);
        } else {
            const result = this.db.prepare(`
                INSERT INTO patient_allergies (
                    patient_id, substance, verification_status, criticality, severity, reaction, status, recorder_id, recorded_at, notes
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, ?)
            `).run(patientId, substance, verificationStatus, criticality, severity, reaction, status, userId, notes);
            this.logAudit('INSERT', 'patient_allergies', result.lastInsertRowid, userId, `Recorded allergy ${substance}`);
            return this.db.prepare('SELECT * FROM patient_allergies WHERE id = ?').get(Number(result.lastInsertRowid));
        }
    }

    deleteAllergy(allergyId: number, actingUserId?: number, reason = '') {
        const clean = String(reason || '').trim();
        const existing = this.db.prepare('SELECT id, status FROM patient_allergies WHERE id = ?')
            .get(Number(allergyId)) as any;
        if (!existing) throw new Error('Allergy record not found.');
        const result = this.db.prepare(`UPDATE patient_allergies
            SET status = 'entered-in-error' WHERE id = ?`).run(Number(allergyId));
        this.logAudit('ENTERED_IN_ERROR', 'patient_allergies', allergyId, actingUserId,
            clean ? `Allergy marked entered-in-error: ${clean}` : 'Allergy marked entered-in-error');
        return result;
    }

    // Conditions (Problem List) Management
    getConditions(patientId: number) {
        return this.db.prepare(`
            SELECT c.*, c.code as icd10_code, c.clinical_status as status, u.name as recorder_name
            FROM patient_conditions c
            LEFT JOIN users u ON c.recorder_id = u.id
            WHERE c.patient_id = ?
            ORDER BY CASE WHEN c.clinical_status = 'active' THEN 0 ELSE 1 END, c.id DESC
        `).all(Number(patientId));
    }

    saveCondition(condition: any, actingUserId?: number) {
        if (!condition) throw new Error('Condition data is required');
        const patientId = Number(condition.patient_id);
        if (!patientId) throw new Error('patient_id is required');
        const conditionName = String(condition.condition_name || condition.name || '').trim();
        if (!conditionName) throw new Error('condition_name is required');

        const code = condition.code || condition.icd10_code || '';
        const category = condition.category || 'chronic-problem';
        const clinicalStatus = condition.clinical_status || condition.status || 'active';
        const onsetDate = condition.onset_date || null;
        const notes = condition.notes || '';
        const userId = this.resolveActorId(actingUserId, condition.recorder_id);

        if (condition.id) {
            this.db.prepare(`
                UPDATE patient_conditions
                SET condition_name = ?, code = ?, category = ?, clinical_status = ?, onset_date = ?, notes = ?
                WHERE id = ? AND patient_id = ?
            `).run(conditionName, code, category, clinicalStatus, onsetDate, notes, condition.id, patientId);
            this.logAudit('UPDATE', 'patient_conditions', condition.id, userId, `Updated condition ${conditionName}`);
            return this.db.prepare('SELECT *, code as icd10_code, clinical_status as status FROM patient_conditions WHERE id = ?').get(condition.id);
        } else {
            const result = this.db.prepare(`
                INSERT INTO patient_conditions (
                    patient_id, condition_name, code, category, clinical_status, onset_date, recorder_id, recorded_at, notes
                ) VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, ?)
            `).run(patientId, conditionName, code, category, clinicalStatus, onsetDate, userId, notes);
            this.logAudit('INSERT', 'patient_conditions', result.lastInsertRowid, userId, `Recorded condition ${conditionName}`);
            return this.db.prepare('SELECT *, code as icd10_code, clinical_status as status FROM patient_conditions WHERE id = ?').get(Number(result.lastInsertRowid));
        }
    }

    deleteCondition(conditionId: number, actingUserId?: number, reason = '') {
        const clean = String(reason || '').trim();
        const existing = this.db.prepare('SELECT id, clinical_status FROM patient_conditions WHERE id = ?')
            .get(Number(conditionId)) as any;
        if (!existing) throw new Error('Condition record not found.');
        const result = this.db.prepare(`UPDATE patient_conditions
            SET clinical_status = 'entered-in-error' WHERE id = ?`).run(Number(conditionId));
        this.logAudit('ENTERED_IN_ERROR', 'patient_conditions', conditionId, actingUserId,
            clean ? `Condition marked entered-in-error: ${clean}` : 'Condition marked entered-in-error');
        return result;
    }

    // Medications Management
    getMedications(patientId: number) {
        return this.db.prepare(`
            SELECT m.*, m.medicine_name as medication_name, u.name as recorder_name
            FROM patient_medications m
            LEFT JOIN users u ON m.recorder_id = u.id
            WHERE m.patient_id = ?
            ORDER BY CASE WHEN m.status = 'active' THEN 0 ELSE 1 END, m.id DESC
        `).all(Number(patientId));
    }

    saveMedication(medication: any, actingUserId?: number) {
        if (!medication) throw new Error('Medication data is required');
        const patientId = Number(medication.patient_id);
        if (!patientId) throw new Error('patient_id is required');
        const medicineName = String(medication.medicine_name || medication.medication_name || medication.name || '').trim();
        if (!medicineName) throw new Error('medicine_name is required');

        const dosage = medication.dosage || '';
        const frequency = medication.frequency || '';
        const status = medication.status || 'active';
        const startDate = medication.start_date || null;
        const endDate = medication.end_date || null;
        const notes = medication.notes || '';
        const userId = this.resolveActorId(actingUserId, medication.recorder_id);

        if (medication.id) {
            this.db.prepare(`
                UPDATE patient_medications
                SET medicine_name = ?, dosage = ?, frequency = ?, status = ?, start_date = ?, end_date = ?, notes = ?
                WHERE id = ? AND patient_id = ?
            `).run(medicineName, dosage, frequency, status, startDate, endDate, notes, medication.id, patientId);
            this.logAudit('UPDATE', 'patient_medications', medication.id, userId, `Updated medication ${medicineName}`);
            this.sweepExpiredMedications();
            return this.db.prepare('SELECT *, medicine_name as medication_name FROM patient_medications WHERE id = ?').get(medication.id);
        } else {
            const result = this.db.prepare(`
                INSERT INTO patient_medications (
                    patient_id, medicine_name, dosage, frequency, status, start_date, end_date, recorder_id, recorded_at, notes
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, ?)
            `).run(patientId, medicineName, dosage, frequency, status, startDate, endDate, userId, notes);
            this.logAudit('INSERT', 'patient_medications', result.lastInsertRowid, userId, `Recorded medication ${medicineName}`);
            this.sweepExpiredMedications();
            return this.db.prepare('SELECT *, medicine_name as medication_name FROM patient_medications WHERE id = ?').get(Number(result.lastInsertRowid));
        }
    }

    deleteMedication(medicationId: number, actingUserId?: number, reason = '') {
        const clean = String(reason || '').trim();
        const existing = this.db.prepare('SELECT id, status FROM patient_medications WHERE id = ?')
            .get(Number(medicationId)) as any;
        if (!existing) throw new Error('Medication record not found.');
        const result = this.db.prepare(`UPDATE patient_medications
            SET status = 'entered-in-error' WHERE id = ?`).run(Number(medicationId));
        this.logAudit('ENTERED_IN_ERROR', 'patient_medications', medicationId, actingUserId,
            clean ? `Medication marked entered-in-error: ${clean}` : 'Medication marked entered-in-error');
        return result;
    }

    /**
     * Imports one outside medication into the active list (M3). Runs the
     * same allergy-conflict gate as prescribing: a conflicting import needs
     * an explicit override reason, which is recorded in the audit trail.
     * Already-active duplicates are returned, never duplicated.
     */
    importExternalMedication(patientId: number, med: {
        medicine_name?: string; name?: string; dosage?: string; frequency?: string; source?: string | null;
    }, overrideReason?: string | null, actingUserId?: number) {
        const pId = Number(patientId);
        if (!Number.isInteger(pId) || pId <= 0) throw new Error('patient_id is required.');
        const medName = String(med?.medicine_name || med?.name || '').trim();
        if (!medName) throw new Error('medicine_name is required.');
        const activeAllergies = this.db.prepare(
            "SELECT id, substance, reaction, severity FROM patient_allergies WHERE patient_id = ? AND status = 'active'"
        ).all(pId) as any[];
        const conflict = this.isAllergyConflict({ medicine: medName }, activeAllergies || []);
        if (conflict && !String(overrideReason || '').trim()) {
            throw new Error(`Cannot import '${medName}': conflicting with active allergy ` +
                `'${conflict.substance}'${conflict.reaction ? ` (${conflict.reaction})` : ''}. ` +
                `An explicit override reason is required.`);
        }
        const existing = this.db.prepare(
            `SELECT *, medicine_name as medication_name FROM patient_medications
             WHERE patient_id = ? AND LOWER(medicine_name) = LOWER(?) AND status = 'active'`
        ).get(pId, medName) as any;
        if (existing) return existing;
        const notes = String(med?.source || 'Imported from outside record').slice(0, 500);
        const result = this.db.prepare(`
            INSERT INTO patient_medications (
                patient_id, medicine_name, dosage, frequency, status, start_date, recorder_id, recorded_at, notes
            ) VALUES (?, ?, ?, ?, 'active', CURRENT_DATE, ?, CURRENT_TIMESTAMP, ?)
        `).run(pId, medName, String(med?.dosage || ''), String(med?.frequency || ''),
            actingUserId ?? null, overrideReason?.trim() ? `${notes} [override: ${overrideReason.trim().slice(0, 200)}]` : notes);
        this.logAudit('INSERT', 'patient_medications', Number(result.lastInsertRowid), actingUserId,
            `Imported outside medication ${medName}`);
        return this.db.prepare('SELECT *, medicine_name as medication_name FROM patient_medications WHERE id = ?')
            .get(Number(result.lastInsertRowid));
    }

    // Patient Clinical Safety Context
    getPatientSafetyContext(patientId: number) {
        const pId = Number(patientId);
        const allergies = this.getAllergies(pId);
        const activeAllergies = allergies.filter((a: any) => a.status === 'active');
        const conditions = this.getConditions(pId);
        const activeConditions = conditions.filter((c: any) => c.clinical_status === 'active' || c.status === 'active');
        const medications = this.getMedications(pId);
        const activeMedications = medications.filter((m: any) => m.status === 'active');
        const hasLifeThreatening = activeAllergies.some((a: any) =>
            a.severity === 'life-threatening' || a.severity === 'severe' || a.criticality === 'high');

        return {
            patient_id: pId,
            allergies,
            active_allergies: activeAllergies,
            has_active_allergies: activeAllergies.length > 0,
            has_life_threatening_allergies: hasLifeThreatening,
            conditions,
            active_conditions: activeConditions,
            medications,
            active_medications: activeMedications
        };
    }

    updateQueueStatus(id: number, status: string, actingUserId: number) {
        if (status === 'in-consult' || status === 'completed') {
            throw new Error('Consultation queue transitions require an encounter command');
        }
        const current = this.db.prepare('SELECT status, facility_id FROM patient_queue WHERE id = ?').get(id) as any;
        if (!current) throw new Error('Queue entry not found.');
        this.assertSameFacility(current, 'Queue entry');
        // Removed and completed rows are terminal: only the encounter
        // commands move completed rows, and nothing revives removed ones.
        if (current.status === 'removed' || current.status === 'completed') {
            throw new Error(`Queue entry is ${current.status} and cannot change status.`);
        }
        const result = this.db.prepare('UPDATE patient_queue SET status = ? WHERE id = ?').run(status, id);
        this.logAudit('UPDATE', 'patient_queue', id, actingUserId, `Updated status to ${status} `);
        return result;
    }

    updateQueueStatusByPatientId(patientId: number, status: string, actingUserId: number) {
        if (status === 'in-consult' || status === 'completed') {
            throw new Error('Consultation queue transitions require an encounter command');
        }
        // Update the most recent non-completed queue entry for this patient
        // Fetch ID first for audit
        const existing = this.db.prepare(`SELECT id FROM patient_queue WHERE patient_id = ? AND status NOT IN ('completed', 'removed') AND facility_id = ? ORDER BY check_in_time DESC LIMIT 1`).get(patientId, this.facilityId());

        if (!existing) return { changes: 0 };

        const result = this.db.prepare(`
            UPDATE patient_queue 
            SET status = ? 
            WHERE id = ?
        `).run(status, existing.id);

        if (result.changes > 0) {
            this.logAudit('UPDATE', 'patient_queue', existing.id, actingUserId, `Updated status to ${status} for patient ${patientId}`);
        }
        return result;
    }

    removeFromQueue(id: number, actingUserId: number, reason = '') {
        this.assertSameFacility(this.db.prepare('SELECT facility_id FROM patient_queue WHERE id = ?').get(id), 'Queue entry');
        const active = this.db.prepare("SELECT id FROM visits WHERE queue_entry_id = ? AND status = 'in-progress'").get(id);
        if (active) throw new Error('Cannot remove a queue entry with an active encounter');
        // Removal preserves the row (and its triage history): terminal
        // 'removed' status instead of DELETE (KB-2).
        const clean = String(reason || '').trim();
        const result = this.db.prepare("UPDATE patient_queue SET status = 'removed' WHERE id = ?").run(id);
        this.logAudit('REMOVE', 'patient_queue', id, actingUserId,
            clean ? `Removed from queue: ${clean}` : 'Removed from queue');
        return result;
    }

    // Audit Logging
    logAudit(action: string, tableName: string, recordId: number | bigint | null, userId: number | null | undefined, details: string) {
        try {
            // Calls through NalamDesk Server also name the joined computer (#193);
            // every row records the facility it happened in (#195).
            this.db.prepare(`
                INSERT INTO audit_logs(action, table_name, record_id, user_id, details, device_id, facility_id)
                VALUES(@action, @tableName, @recordId, @userId, @details, @deviceId, @facilityId)
            `).run({
                action, tableName, recordId: recordId == null ? null : Number(recordId), userId: userId ?? null, details,
                deviceId: currentAuditDeviceId(), facilityId: this.facilityId()
            });
        } catch (e) {
            console.error('Failed to log audit:', e);
        }
    }

    getAuditLogs(limit: number = 100) {
        return this.db.prepare(`
            SELECT al.*, u.name as actor_name, d.name as device_name, COUNT(*) OVER () AS total_count
            FROM audit_logs al 
            LEFT JOIN users u ON al.user_id = u.id 
            LEFT JOIN joined_devices d ON al.device_id = d.id
            ORDER BY al.timestamp DESC LIMIT ?
        `).all(limit);
    }

    /**
     * Authentication-lifecycle audit writers (issue #13). Usernames only —
     * passwords, hashes, tokens, and request payloads never enter the trail.
     * Timestamps come from the DB default; rows are append-only (no UPDATE
     * or DELETE path targets audit_logs anywhere in main sources).
     */
    auditLoginAttempt(input: { username: string; ok: boolean; user?: any }) {
        const name = String(input?.username || '').slice(0, 128);
        const user = input?.user;
        this.logAudit(input?.ok ? 'AUTH_LOGIN' : 'AUTH_LOGIN_FAIL', 'users',
            user?.id ?? null, user?.id ?? null,
            `${input?.ok ? 'Login' : 'Failed login'} for '${name}'${user?.role ? ` (${user.role})` : ''}`);
    }

    auditLogout(input: { user?: any }) {
        const user = input?.user;
        if (!user) return;
        this.logAudit('AUTH_LOGOUT', 'users', user.id, user.id, `Logout for '${user.username}'`);
    }

    auditDenial(input: { user?: any; method: string; channel: 'ipc' | 'lan' }) {
        const user = input?.user;
        this.logAudit('AUTH_DENIED', 'rbac', 0, user?.id ?? null,
            `${user?.role ?? 'anonymous'}#${user?.id ?? '?'} denied ${input?.method} over ${input?.channel}`);
    }

    // Appointment Requests
    getAppointmentRequests() {
        const reqs = this.db.prepare('SELECT * FROM appointment_requests WHERE facility_id = ? ORDER BY created_at DESC')
            .all(this.facilityId());
        // Removed debug logs to prevent leak
        return reqs;
    }

    saveAppointmentRequest(req: any) {
        return this.db.prepare(`
            INSERT OR IGNORE INTO appointment_requests (id, patient_name, phone, date, time, reason, replaces, facility_id)
            VALUES (@id, @patient_name, @phone, @date, @time, @reason, @replaces, @facility_id)
        `).run({ ...req, replaces: req.replaces ?? null, facility_id: this.facilityId() });
    }

    getAppointmentRequest(id: string) {
        return this.db.prepare('SELECT * FROM appointment_requests WHERE id = ? AND facility_id = ?')
            .get(id, this.facilityId()) as { id: string; phone: string; status: string; replaces: string | null } | undefined;
    }

    /**
     * The patient called the visit off (`cancelled`) or it was moved to
     * another time (`moved`): the request says so and an appointment still
     * to come is cancelled. A repeat does nothing.
     */
    cancelAppointmentRequest(id: string, status: 'cancelled' | 'moved' = 'cancelled') {
        this.db.transaction(() => {
            const req = this.db.prepare('SELECT * FROM appointment_requests WHERE id = ?').get(id) as any;
            if (!req) return;
            this.assertSameFacility(req, 'Booking request');
            if (req.status === 'cancelled' || req.status === 'moved') return;
            this.db.prepare('UPDATE appointment_requests SET status = ? WHERE id = ?').run(status, id);
            const appointment = req.appointment_id
                ? this.db.prepare('SELECT id, status FROM appointments WHERE id = ?').get(req.appointment_id) as any
                : undefined;
            // Someone who has arrived or been seen is the front desk's to sort out.
            if (appointment && ['proposed', 'booked', 'confirmed'].includes(String(appointment.status).toLowerCase())) {
                this._transitionAppointment(Number(appointment.id), 'cancelled', {
                    reason: status === 'moved' ? 'Moved to a new time online' : 'Cancelled by the patient online'
                });
            }
        })();
    }

    updateAppointmentRequestStatus(id: string, status: string) {
        this.assertSameFacility(this.db.prepare('SELECT facility_id FROM appointment_requests WHERE id = ?').get(id), 'Booking request');
        return this.db.prepare('UPDATE appointment_requests SET status = ? WHERE id = ?').run(status, id);
    }

    /**
     * Accepts a booking request: finds or creates the patient by phone, books
     * the appointment and marks the request accepted, all in one transaction,
     * so an accepted request always has its appointment. A request already
     * accepted is left as it is, so a retry never books twice.
     */
    acceptAppointmentRequest(id: string, slot: { date: string; time: string }): { created: boolean; appointmentId?: number } {
        if (!this.db) throw new Error('DB not initialized');
        return this.db.transaction(() => {
            const req = this.db.prepare('SELECT * FROM appointment_requests WHERE id = ?').get(id) as any;
            if (!req) throw new Error('Booking request not found.');
            this.assertSameFacility(req, 'Booking request');
            if (req.status === 'accepted') return { created: false };
            const phone = String(req.phone || '');
            const existing = phone
                ? this.db.prepare('SELECT id FROM patients WHERE mobile = ? AND merged_into IS NULL AND active != 0 ORDER BY id LIMIT 1').get(phone) as any
                : undefined;
            const patientId = existing
                ? Number(existing.id)
                : Number(this.savePatient({
                    name: req.patient_name, mobile: phone, age: 0, gender: 'Unknown', address: ''
                }).lastInsertRowid);
            const appointment = this.saveAppointment({ patient_id: patientId, date: slot.date, time: slot.time, reason: req.reason });
            const appointmentId = Number(appointment.lastInsertRowid);
            this.db.prepare("UPDATE appointment_requests SET status = 'accepted', appointment_id = ? WHERE id = ?").run(appointmentId, id);
            return { created: true, appointmentId };
        })();
    }

    // Appointments (Bookings)
    getAppointments(date: string) {
        if (!this.db) throw new Error('DB not initialized');
        // Join with patients to get name
        return this.db.prepare(`
            SELECT a.*, p.name as patient_name, p.mobile as patient_mobile, p.age as patient_age, p.gender as patient_gender, p.address,
                   q.token_no as token_no
            FROM appointments a
            LEFT JOIN patients p ON a.patient_id = p.id
            LEFT JOIN patient_queue q ON q.id = a.queue_entry_id
            WHERE a.date = ? AND a.facility_id = ?
            ORDER BY a.time ASC
        `).all(date, this.facilityId());
    }

    getAppointmentsByPatient(patientId: number) {
        if (!this.db) throw new Error('DB not initialized');
        return this.db.prepare(`
            SELECT a.*, p.name as patient_name, p.mobile as patient_mobile
            FROM appointments a
            LEFT JOIN patients p ON p.id = a.patient_id
            WHERE a.patient_id = ?
            ORDER BY a.date DESC, a.time DESC
        `).all(Number(patientId));
    }

    saveAppointment(appt: any, actingUserId?: number) {
        if (!this.db) throw new Error('DB not initialized');
        if (appt.id) {
            // Status-led writes route through the lifecycle machine with the
            // field edits attached, so validation runs before anything
            // persists and everything commits atomically.
            if (appt.status != null && String(appt.status).trim() !== '') {
                return this.saveAppointmentWithStatus(appt, actingUserId);
            }
            return this.saveAppointmentFields(appt, actingUserId);
        } else {
            // Registration always books; status arrives via transitions.
            return this.db.prepare(`
                INSERT INTO appointments (patient_id, date, time, reason, doctor_id, status, facility_id, department_id)
                VALUES (?, ?, ?, ?, ?, 'booked', ?, ?)
            `).run(appt.patient_id, appt.date, appt.time, appt.reason, appt.doctor_id ?? null,
                this.facilityId(), this.departmentFor(appt.department_id));
        }
    }

    /**
     * Status-bearing update: transition first (validates), field edits and
     * originals-stamping inside the same transaction. arrived is reachable
     * only via check-in (queue entry guaranteed); everything else travels
     * the generic transition with date/time carried along.
     */
    private saveAppointmentWithStatus(appt: any, actingUserId?: number) {
        const raw = String(appt.status || '').toLowerCase();
        const target = DatabaseService.APPOINTMENT_STATUS_ALIASES[raw] || raw;
        const save = this.db.transaction(() => {
            // Guard before any write: a patient change under a live queue
            // entry must fail here, not strand the queue row downstream.
            const before = this.db.prepare('SELECT * FROM appointments WHERE id = ?')
                .get(Number(appt.id)) as any;
            if (!before) throw new Error('Appointment not found.');
            this.assertSameFacility(before, 'Appointment');
            this.assertReassignSafe(before, appt.patient_id);
            // Field edits land first in every branch, so check-in and the
            // transition core both observe the final row (patient, slot).
            this.applyAppointmentFields(appt, true);
            if (target === 'arrived') {
                // ...then check-in re-reads the row: a reassigned
                // patient_id queues the NEW patient, never the old one.
                return this.checkInCore(Number(appt.id), actingUserId);
            }
            return this._transitionAppointment(Number(appt.id), target, {
                reason: appt.status_reason, date: appt.date, time: appt.time
            }, actingUserId ?? undefined);
        });
        return save();
    }

    /**
     * Reassignment guard shared by both write paths: changing the patient
     * under a live queue entry would strand the queue row on the old
     * patient (or hand back their live entry on reuse). Cancel and
     * rebook instead.
     */
    private assertReassignSafe(row: any, newPatientId: unknown) {
        if (newPatientId === undefined) return;
        if (Number(newPatientId) === Number(row?.patient_id)) return;
        if (!row?.queue_entry_id) return;
        const live = this.db.prepare(
            `SELECT id FROM patient_queue WHERE id = ? AND status NOT IN ('completed','removed')`)
            .get(Number(row.queue_entry_id)) as any;
        if (live) {
            throw new Error('Cannot reassign an appointment with a live queue entry. Cancel and rebook instead.');
        }
    }
    private saveAppointmentFields(appt: any, actingUserId?: number) {
        const save = this.db.transaction(() => {
            const row = this.db.prepare('SELECT * FROM appointments WHERE id = ?')
                .get(Number(appt.id)) as any;
            if (!row) throw new Error('Appointment not found.');
            this.assertSameFacility(row, 'Appointment');
            // Terminals never edit: rebook instead. History must stay final.
            const state = String(row.status || '').toLowerCase();
            if (['fulfilled', 'cancelled', 'no-show'].includes(state)) {
                throw new Error(`Cannot edit a ${state} appointment.`);
            }
            const dateMoved = appt.date !== undefined && String(appt.date) !== String(row.date);
            const timeMoved = appt.time !== undefined && String(appt.time) !== String(row.time);
            const patientMoved = appt.patient_id !== undefined && Number(appt.patient_id) !== Number(row.patient_id);
            const doctorMoved = appt.doctor_id !== undefined && Number(appt.doctor_id ?? null) !== Number(row.doctor_id ?? null);
            const reasonMoved = appt.reason !== undefined && String(appt.reason ?? '') !== String(row.reason ?? '');
            // Shared guard: no reassignment under a live queue entry.
            this.assertReassignSafe(row, appt.patient_id);
            this.applyAppointmentFields(appt, true);
            const notes: string[] = [];
            if (dateMoved || timeMoved) {
                notes.push(`Rescheduled ${dateMoved ? `to ${appt.date}` : ''}${dateMoved && timeMoved ? ' ' : ''}${timeMoved ? `${appt.time}` : ''}`.trim() || 'Rescheduled');
            }
            // Reassignment is a silent rebook without this: who the slot
            // belongs to changes, so it lands in history and audit too.
            if (patientMoved) notes.push(`Reassigned to patient ${appt.patient_id}`);
            if (doctorMoved) notes.push(`Reassigned to doctor ${appt.doctor_id ?? 'unassigned'}`);
            if (reasonMoved) notes.push('Reason updated');
            if (notes.length > 0) {
                const from = String(row.status || '').toLowerCase();
                this.db.prepare(`INSERT INTO appointment_history
                    (appointment_id, from_status, to_status, reason, actor_id)
                    VALUES (?, ?, ?, ?, ?)`)
                    .run(Number(appt.id), from, from, notes.join('; '), actingUserId ?? null);
                this.logAudit('APPOINTMENT_RESCHEDULE', 'appointments', Number(appt.id),
                    actingUserId ?? null, `Appointment edited (still ${from}): ${notes.join('; ')}`);
            }
            return { id: Number(appt.id) };
        });
        return save();
    }

    /** Shared field writer: whitelisted columns plus originals-stamping. */
    private applyAppointmentFields(appt: any, stampOriginals: boolean) {
        const fields: string[] = [];
        const params: unknown[] = [];
        for (const key of ['patient_id', 'reason', 'doctor_id']) {
            if (appt[key] !== undefined) {
                fields.push(`${key} = ?`);
                params.push(appt[key]);
            }
        }
        const row = this.db.prepare('SELECT date, time, original_date, original_time FROM appointments WHERE id = ?')
            .get(Number(appt.id)) as any;
        const dateMoved = appt.date !== undefined && row && String(appt.date) !== String(row.date);
        const timeMoved = appt.time !== undefined && row && String(appt.time) !== String(row.time);
        // Any move stamps BOTH originals when empty: a date-only move
        // must still freeze the original time, or a later time change
        // would record the wrong provenance.
        if (dateMoved) {
            fields.push('date = ?');
            params.push(appt.date);
        }
        if (timeMoved) {
            fields.push('time = ?');
            params.push(appt.time);
        }
        if ((dateMoved || timeMoved) && row) {
            if (!row.original_date) {
                fields.push('original_date = ?');
                params.push(row.date);
            }
            if (!row.original_time) {
                fields.push('original_time = ?');
                params.push(row.time);
            }
        }
        if (fields.length === 0) return { changes: 0 };
        params.push(Number(appt.id));
        return this.db.prepare(`UPDATE appointments SET ${fields.join(', ')} WHERE id = ?`).run(...params);
    }

    /**
     * Appointment lifecycle (issue #19): reasoned states with append-only
     * history. Terminals (fulfilled/cancelled/no-show) never reopen --
     * rebook instead, so history never lies.
     */
    static readonly APPOINTMENT_STATUSES = [
        'proposed', 'booked', 'confirmed', 'arrived', 'fulfilled', 'cancelled', 'no-show'
    ];

    private static readonly APPOINTMENT_TRANSITIONS: Record<string, string[]> = {
        proposed: ['booked', 'cancelled'],
        booked: ['confirmed', 'cancelled'],
        // confirmed -> arrived is NOT listed: arrival runs only through
        // check-in (queue entry guaranteed), never through the generic
        // transition desk roles hold.
        confirmed: ['cancelled', 'no-show'],
        // arrived -> fulfilled is NOT listed: fulfillment runs only through
        // fulfillAppointment (visit-linked, doctor/admin), never through the
        // generic transition both desk roles hold.
        arrived: ['cancelled', 'no-show'],
        fulfilled: [],
        cancelled: [],
        'no-show': []
    };

    transitionAppointment(id: number, to: string, input?: { reason?: string; date?: string; time?: string }, actorId?: number) {
        // Transactional core split: checkInAppointment and fulfillAppointment
        // call the core inside their own transactions (better-sqlite3
        // transactions do not nest), while direct callers get atomicity here.
        return this.db.transaction(() =>
            this._transitionAppointment(Number(id), String(to || ''), input, actorId))();
    }

    /**
     * Legacy uppercase statuses from pre-lifecycle callers (dashboard
     * check-in). Folded before validation so old flows travel the audited
     * path instead of breaking or bypassing it.
     */
    private static readonly APPOINTMENT_STATUS_ALIASES: Record<string, string> = {
        checked_in: 'arrived', completed: 'fulfilled',
        confirmed: 'confirmed', cancelled: 'cancelled'
    };

    private _transitionAppointment(id: number, to: string, input?: { reason?: string; date?: string; time?: string }, actorId?: number, priv?: { allowFulfill?: boolean; allowArrive?: boolean }) {
        const rawTarget = String(to || '').toLowerCase();
        const target = DatabaseService.APPOINTMENT_STATUS_ALIASES[rawTarget] || rawTarget;
        if (!DatabaseService.APPOINTMENT_STATUSES.includes(target)) {
            throw new Error(`Unknown appointment status: ${to}.`);
        }
        const row = this.db.prepare('SELECT * FROM appointments WHERE id = ?').get(Number(id)) as any;
        if (!row) throw new Error('Appointment not found.');
        this.assertSameFacility(row, 'Appointment');
        const from = String(row.status || '').toLowerCase();
        const allowed = DatabaseService.APPOINTMENT_TRANSITIONS[from] || [];
        const privileged =
            (target === 'fulfilled' && from === 'arrived' && priv?.allowFulfill) ||
            (target === 'arrived' && from === 'confirmed' && priv?.allowArrive);
        if (!allowed.includes(target) && !privileged) {
            throw new Error(`Cannot move appointment from ${from || 'unknown'} to ${target}.`);
        }
        const reason = String(input?.reason || '').trim();
        if ((target === 'cancelled' || target === 'no-show') && !reason) {
            throw new Error('A reason is required to cancel or mark no-show.');
        }
        const actor = actorId != null ? Number(actorId) : null;
        const updates: string[] = ['status = ?'];
        const params: unknown[] = [target];
        // First reschedule stamps BOTH originals, even when only one side
        // moves: a later change must never rewrite history with a new time.
        const dateMoved = input && typeof (input as any).date === 'string' && (input as any).date !== row.date;
        const timeMoved = input && typeof (input as any).time === 'string' && (input as any).time !== row.time;
        if (dateMoved) {
            updates.push('date = ?');
            params.push((input as any).date);
        }
        if (timeMoved) {
            updates.push('time = ?');
            params.push((input as any).time);
        }
        if ((dateMoved || timeMoved) && !row.original_date) {
            updates.push('original_date = ?');
            params.push(row.date);
        }
        if ((dateMoved || timeMoved) && !row.original_time) {
            updates.push('original_time = ?');
            params.push(row.time);
        }
        if (target === 'cancelled' || target === 'no-show') {
            updates.push('status_reason = ?');
            params.push(reason);
        }
        params.push(Number(id));
        this.db.prepare(`UPDATE appointments SET ${updates.join(', ')} WHERE id = ?`).run(...params);
        this.db.prepare(`INSERT INTO appointment_history
            (appointment_id, from_status, to_status, reason, actor_id)
            VALUES (?, ?, ?, ?, ?)`)
            .run(Number(id), from, target, reason || null, actor);
        this.logAudit('APPOINTMENT_TRANSITION', 'appointments', Number(id), actor,
            `Appointment ${from} -> ${target}${reason ? `: ${reason}` : ''}`);
        return { id: Number(id), from, to: target };
    }

    getAppointmentHistory(appointmentId: number) {
        return this.db.prepare(`SELECT h.*, u.name as actor_name
            FROM appointment_history h LEFT JOIN users u ON u.id = h.actor_id
            WHERE h.appointment_id = ? ORDER BY h.created_at ASC, h.id ASC`)
            .all(Number(appointmentId));
    }

    /** Source booking for a visit (chart display of the encounter link). */
    getAppointmentByVisit(visitId: number) {
        return this.db.prepare(`SELECT a.*, p.name as patient_name
            FROM appointments a LEFT JOIN patients p ON p.id = a.patient_id
            WHERE a.visit_id = ? LIMIT 1`).get(Number(visitId));
    }

    /**
     * Slot conflicts: same doctor (or whole clinic when no doctor given),
     * same day, overlapping 30-minute windows, ignoring terminals.
     * Warns, never blocks -- the UI offers an explicit override.
     */
    detectConflicts(input: { doctorId?: number; date?: string; time?: string; excludeId?: number }) {
        const date = String(input?.date || '').slice(0, 10);
        const time = String(input?.time || '').slice(0, 5);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return [];
        const [h, m] = time.split(':').map(Number);
        if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || h > 23 || m < 0 || m > 59) return [];
        const startMin = h * 60 + m;
        const endMin = startMin + 30;
        const toMin = (t: string) => {
            const [th, tm] = String(t || '').slice(0, 5).split(':').map(Number);
            if (!Number.isInteger(th) || !Number.isInteger(tm)) return NaN;
            return th * 60 + tm;
        };
        const filters = [`date = ?`, `status NOT IN ('fulfilled','cancelled','no-show')`];
        const params: unknown[] = [date];
        if (input?.doctorId != null) {
            filters.push('doctor_id = ?');
            params.push(Number(input.doctorId));
        }
        if (input?.excludeId != null) {
            filters.push('id != ?');
            params.push(Number(input.excludeId));
        }
        const rows = this.db.prepare(`SELECT id, patient_id, date, time, status, doctor_id
            FROM appointments WHERE ${filters.join(' AND ')}`).all(...params) as any[];
        return rows.filter((r) => {
            const rStart = toMin(r.time);
            if (!Number.isFinite(rStart)) return false;
            return rStart < endMin && startMin < rStart + 30;
        });
    }

    /**
     * Idempotent check-in: confirmed -> arrived plus exactly one queue
     * entry. The whole unit runs in one transaction, so a queue failure
     * rolls the transition back instead of stranding an arrived booking.
     * Retries repair: arrived-without-live-queue skips straight to
     * queueing instead of attempting an illegal arrived -> arrived move.
     * Concurrency: the Electron main process is single-threaded and
     * better-sqlite3 is synchronous, so two check-ins cannot interleave
     * mid-transaction; the re-read inside covers sequential retries.
     */
    checkInAppointment(id: number, actingUserId?: number) {
        return this.db.transaction(() => this.checkInCore(Number(id), actingUserId))();
    }

    /** Transaction body shared by checkInAppointment and saveAppointment. */
    private checkInCore(id: number, actingUserId?: number) {
        const row = this.db.prepare('SELECT * FROM appointments WHERE id = ?').get(Number(id)) as any;
        if (!row) throw new Error('Appointment not found.');
        this.assertSameFacility(row, 'Appointment');
        // Status first: terminals and non-queueable states never reach the
        // reuse check, so a cancelled row with a stale live queue entry
        // cannot check itself back in through the reuse shortcut.
        const state = String(row.status || '').toLowerCase();
        if (!['confirmed', 'arrived'].includes(state)) {
            throw new Error(`Cannot check in an appointment with status ${state || 'unknown'}.`);
        }
        if (row.queue_entry_id) {
            const live = this.db.prepare(
                `SELECT id FROM patient_queue WHERE id = ? AND status NOT IN ('completed','removed')`)
                .get(Number(row.queue_entry_id)) as any;
            if (live) {
                const token = this.db.prepare('SELECT token_no FROM patient_queue WHERE id = ?').get(Number(row.queue_entry_id)) as any;
                return { appointmentId: Number(id), queueEntryId: Number(row.queue_entry_id), tokenNo: token?.token_no ?? null, reused: true };
            }
        }
        if (state !== 'arrived') {
            this._transitionAppointment(Number(id), 'arrived', undefined, actingUserId ?? undefined, { allowArrive: true });
        }
        const queued: any = this.addToQueue(row.patient_id, { priority: 2, department_id: row.department_id ?? null }, actingUserId);
        const queueEntryId = Number(queued.lastInsertRowid ?? queued.id);
        this.db.prepare('UPDATE appointments SET queue_entry_id = ? WHERE id = ?').run(queueEntryId, Number(id));
        return { appointmentId: Number(id), queueEntryId, tokenNo: queued.tokenNo ?? null, reused: false };
    }

    /**
     * Link the visit an appointment produced (consult completion path).
     * The visit must exist and belong to the appointment's patient --
     * cross-patient linkage is rejected, not recorded.
     */
    fulfillAppointment(id: number, visitId: number, actingUserId?: number) {
        const fulfill = this.db.transaction(() => {
            const row = this.db.prepare('SELECT id, patient_id, status, doctor_id, facility_id FROM appointments WHERE id = ?').get(Number(id)) as any;
            if (!row) throw new Error('Appointment not found.');
            this.assertSameFacility(row, 'Appointment');
            this.assertFulfillDoctor(row, actingUserId);
            const visit = this.db.prepare('SELECT id, patient_id, status FROM visits WHERE id = ?').get(Number(visitId)) as any;
            if (!visit) throw new Error('Visit not found.');
            if (Number(visit.patient_id) !== Number(row.patient_id)) {
                throw new Error('Visit belongs to another patient.');
            }
            // A completion record must be finished and unclaimed: linking
            // an in-progress visit (or one already closing another booking)
            // would certify care that hasn't happened yet.
            if (String(visit.status || '') !== 'finished') {
                throw new Error('Only finished visits can fulfill an appointment.');
            }
            const claimed = this.db.prepare(
                'SELECT id FROM appointments WHERE visit_id = ? AND id != ?').get(Number(visitId), Number(id)) as any;
            if (claimed) {
                throw new Error('Visit is already linked to another appointment.');
            }
            const moved = this._transitionAppointment(Number(id), 'fulfilled', undefined, actingUserId ?? undefined, { allowFulfill: true });
            this.db.prepare('UPDATE appointments SET visit_id = ? WHERE id = ?').run(Number(visitId), Number(id));
            return { ...moved, visitId: Number(visitId) };
        });
        return fulfill();
    }

    /**
     * Practitioner binding for fulfillment: when the booking names a
     * doctor, only that doctor (or an admin overriding) may close it.
     * Anyone else gets a named rejection, not a silent link.
     * Fail-closed on unknown actors: a fulfillment without a resolvable
     * user never proceeds, even if the row is unassigned.
     */
    private assertFulfillDoctor(row: any, actingUserId?: number) {
        if (actingUserId == null) {
            throw new Error('An authenticated user is required to fulfill.');
        }
        const actor = this.db.prepare('SELECT role FROM users WHERE id = ?').get(Number(actingUserId)) as any;
        if (!actor) throw new Error('Acting user not found.');
        if (actor.role === 'admin') return;
        if (row?.doctor_id == null) return;
        if (Number(row.doctor_id) !== Number(actingUserId)) {
            throw new Error('Only the assigned doctor (or an admin) can fulfill this appointment.');
        }
    }

    searchConditions(query?: string, limit?: number) {
        return catalog.searchConditions(this.db, query, limit);
    }

    searchMedicines(query?: string, limit?: number) {
        return catalog.searchMedicines(this.db, query, limit);
    }

    createCondition(input: any) {
        return catalog.createCondition(this.db, input);
    }

    createMedicine(input: any) {
        return catalog.createMedicine(this.db, input);
    }

    getConditionMedPresets(conditionId: number) {
        return catalog.getConditionMedPresets(this.db, conditionId);
    }

    listConditions(includeRetired = false) {
        return catalog.listConditions(this.db, includeRetired);
    }

    listMedicines(includeRetired = false) {
        return catalog.listMedicines(this.db, includeRetired);
    }

    updateCondition(input: any) {
        return catalog.updateCondition(this.db, input);
    }

    updateMedicine(input: any) {
        return catalog.updateMedicine(this.db, input);
    }

    retireCondition(id: number) {
        return catalog.retireCondition(this.db, id);
    }

    retireMedicine(id: number) {
        return catalog.retireMedicine(this.db, id);
    }

    replaceConditionMedPresets(input: any) {
        return catalog.replaceConditionMedPresets(this.db, input);
    }

    logStats() {
        if (!this.db) return;
        try {
            const users = this.db.prepare('SELECT count(*) as c FROM users').get().c;
            const patients = this.db.prepare('SELECT count(*) as c FROM patients').get().c;
            const visits = this.db.prepare('SELECT count(*) as c FROM visits').get().c;
            const queue = this.db.prepare('SELECT count(*) as c FROM patient_queue').get().c;
            console.log('--- [DB STATS] ---');
            console.log(`Users: ${users}`);
            console.log(`Patients: ${patients}`);
            console.log(`Visits: ${visits}`);
            console.log(`Queue: ${queue}`);
            console.log('------------------');
        } catch (e) {
            console.error('Failed to log stats:', e);
        }
    }
}
