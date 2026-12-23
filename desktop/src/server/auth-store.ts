// Server-side auth state for NalamDesk Server (#193): the session signing
// key kept in the vault, one-time join codes, joined computers and their
// revocable credentials, and refreshable user sessions bound to a computer.
//
// Only SHA-256 hashes of codes and tokens are stored. Tokens carry 256 bits
// of randomness, so a fast hash is enough; join code secrets are short but
// live for minutes, are single use, and are attempt-limited by the caller.

import * as crypto from 'node:crypto';

export type Clock = () => number;

/** better-sqlite3-shaped handle (also satisfied by the test adapter). */
export interface SqlHandle {
    prepare(sql: string): { run(...args: any[]): any; get(...args: any[]): any; all(...args: any[]): any[] };
    transaction<T extends (...args: any[]) => any>(fn: T): T;
}

export class AuthStoreNotReady extends Error {
    constructor() { super('AUTH_STORE_NOT_READY'); }
}

export interface JoinedDevice {
    id: string;
    name: string;
    joinedAt: number;
    joinIp: string | null;
    lastSeenAt: number | null;
    lastIp: string | null;
    revokedAt: number | null;
}

export interface ServerSession {
    id: string;
    userId: number;
    /** The user's current role (the token's role must match it). */
    role: string | null;
    deviceId: string | null;
    facilityId: number | null;
    expiresAt: number;
}

export interface SessionPolicy {
    /** Idle lifetime: each refresh pushes expiry this far out. */
    idleMs: number;
    /** Hard lifetime from sign-in, regardless of refreshes. */
    absoluteMs: number;
}

export const DEFAULT_SESSION_POLICY: SessionPolicy = {
    idleMs: 12 * 60 * 60_000,
    absoluteMs: 24 * 60 * 60_000
};

export const SIGNING_KEY_SECRET = 'session_signing_key';
/** The self-signed certificate and key, as JSON; see tls.ts. */
export const TLS_SECRET = 'tls_certificate';
const DEVICE_TOKEN_PREFIX = 'ndd_';
const REFRESH_TOKEN_PREFIX = 'ndr_';
const LAST_SEEN_THROTTLE_MS = 60_000;

const sha256 = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
/** Changes whenever the user's password hash changes; never reveals it. */
const credentialStamp = (passwordHash: unknown) => sha256(`nalamdesk-session:${String(passwordHash ?? '')}`);
const randomToken = () => crypto.randomBytes(32).toString('base64url');

function hashesEqual(a: string, b: string): boolean {
    const left = Buffer.from(a, 'hex');
    const right = Buffer.from(b, 'hex');
    return left.length === right.length && crypto.timingSafeEqual(left, right);
}

/** Splits `<prefix><id>.<secret>`; null when malformed. */
function splitToken(token: unknown, prefix: string): { id: string; secret: string } | null {
    if (typeof token !== 'string' || !token.startsWith(prefix) || token.length > 512) return null;
    const body = token.slice(prefix.length);
    const dot = body.indexOf('.');
    if (dot <= 0 || dot === body.length - 1) return null;
    return { id: body.slice(0, dot), secret: body.slice(dot + 1) };
}

/** What a computer says about itself when it joins. */
export interface JoiningComputer {
    deviceName: string;
    ip: string | null;
    publicKeySha256?: string | null;
}

export class ServerAuthStore {
    private readonly cachedSecrets = new Map<string, string>();

    constructor(
        private readonly handle: () => SqlHandle | null | undefined,
        private readonly now: Clock = Date.now,
        private readonly policy: SessionPolicy = DEFAULT_SESSION_POLICY
    ) { }

    /** Throws AuthStoreNotReady until the vault is open. */
    assertReady(): void {
        this.db();
    }

    private db(): SqlHandle {
        const db = this.handle();
        if (!db) throw new AuthStoreNotReady();
        return db;
    }

    // --- Vault secrets ----------------------------------------------------

    /** Returns the named secret, creating it on first use. */
    getOrCreateSecret(name: string, generate: () => string = () => crypto.randomBytes(64).toString('base64')): string {
        const cached = this.cachedSecrets.get(name);
        if (cached) return cached;
        const db = this.db();
        const read = () => db.prepare('SELECT value FROM server_secrets WHERE name = ?').get(name)?.value as string | undefined;
        let value = read();
        if (!value) {
            db.prepare('INSERT OR IGNORE INTO server_secrets (name, value, created_at) VALUES (?, ?, ?)')
                .run(name, generate(), this.now());
            value = read()!;
        }
        this.cachedSecrets.set(name, value);
        return value;
    }

    /** A stored secret, or null. Not cached: a restore may have replaced it. */
    readSecret(name: string): string | null {
        return this.db().prepare('SELECT value FROM server_secrets WHERE name = ?').get(name)?.value ?? null;
    }

    writeSecret(name: string, value: string): void {
        this.db().prepare('INSERT OR REPLACE INTO server_secrets (name, value, created_at) VALUES (?, ?, ?)')
            .run(name, value, this.now());
        this.cachedSecrets.delete(name);
    }

    deleteSecret(name: string): void {
        this.db().prepare('DELETE FROM server_secrets WHERE name = ?').run(name);
        this.cachedSecrets.delete(name);
    }

    /** Replaces the session signing key: every issued access token stops working. */
    rotateSigningKey(): void {
        this.db().prepare('INSERT OR REPLACE INTO server_secrets (name, value, created_at) VALUES (?, ?, ?)')
            .run(SIGNING_KEY_SECRET, crypto.randomBytes(64).toString('base64'), this.now());
        this.cachedSecrets.delete(SIGNING_KEY_SECRET);
    }

    /** Signs everyone out, refresh tokens included, and voids waiting join codes. */
    endAllAccess(reason: string): void {
        endAllAccess(this.db(), reason, this.now());
        this.cachedSecrets.delete(SIGNING_KEY_SECRET);
    }

    /** Runs `work` so that all of its writes are kept, or none. */
    transaction(work: () => void): void {
        try {
            this.db().transaction(work)();
        } finally {
            // What was cached may belong to writes that did not happen.
            this.cachedSecrets.clear();
        }
    }

    /** Drops cached secrets, e.g. after a restore swaps the database. */
    clearCache(): void {
        this.cachedSecrets.clear();
    }

    // --- Join codes -------------------------------------------------------

    /** Stores a one-time join code secret; the caller formats and shows it. */
    issueJoinCode(input: { secret: string; createdBy: number | null; deviceName?: string | null; ttlMs: number }) {
        const createdAt = this.now();
        const expiresAt = createdAt + input.ttlMs;
        const result = this.db().prepare(`
            INSERT INTO join_codes (code_hash, device_name, created_by, created_at, expires_at)
            VALUES (?, ?, ?, ?, ?)
        `).run(sha256(input.secret), input.deviceName ?? null, input.createdBy, createdAt, expiresAt);
        return { id: Number(result.lastInsertRowid), expiresAt };
    }

    /**
     * Redeems a join code secret once and registers the computer. Returns the
     * device credential (shown to the client once) or null when the code is
     * unknown, used, revoked or expired.
     */
    redeemJoinCode(secret: string, input: JoiningComputer): { device: JoinedDevice; token: string } | null {
        return this.redeem('code_hash', sha256(secret), input);
    }

    // --- Join links (through the relay) ------------------------------------

    /** A join link's one-time key, by the SHA-256 of its public half. */
    issueJoinLink(input: { clientKeySha256: string; createdBy: number | null; deviceName?: string | null; ttlMs: number }): { expiresAt: number } {
        const now = this.now();
        const expiresAt = now + input.ttlMs;
        // No short code redeems it: `code_hash` is the hash of no code.
        this.db().prepare(`
            INSERT INTO join_codes (code_hash, client_key_sha256, device_name, created_by, created_at, expires_at)
            VALUES (?, ?, ?, ?, ?, ?)
        `).run(`link:${input.clientKeySha256}`, input.clientKeySha256, input.deviceName ?? null, input.createdBy, now, expiresAt);
        return { expiresAt };
    }

    /** True while a join link waits for the computer that holds this key. */
    isWaitingJoinKey(clientKeySha256: string): boolean {
        return !!this.db().prepare(`
            SELECT 1 FROM join_codes
            WHERE client_key_sha256 = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?
        `).get(clientKeySha256, this.now());
    }

    /** Joins the computer that proved a waiting link's one-time key, which then stops working. */
    redeemJoinLink(clientKeySha256: string, input: JoiningComputer): { device: JoinedDevice; token: string } | null {
        return this.redeem('client_key_sha256', clientKeySha256, input);
    }

    private redeem(column: 'code_hash' | 'client_key_sha256', value: string, input: JoiningComputer):
        { device: JoinedDevice; token: string } | null {
        const db = this.db();
        const now = this.now();
        return db.transaction(() => {
            const code = db.prepare(`
                SELECT id, device_name FROM join_codes
                WHERE ${column} = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?
            `).get(value, now) as { id: number; device_name: string | null } | undefined;
            if (!code) return null;
            const id = crypto.randomUUID();
            const credential = randomToken();
            const name = (code.device_name || input.deviceName || 'Unnamed computer').slice(0, 100);
            db.prepare(`
                INSERT INTO joined_devices (id, name, credential_hash, joined_at, join_code_id, join_ip, last_seen_at, last_ip, public_key_sha256)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(id, name, sha256(credential), now, code.id, input.ip, now, input.ip, input.publicKeySha256 ?? null);
            db.prepare('UPDATE join_codes SET used_at = ?, used_by_device = ? WHERE id = ?').run(now, id, code.id);
            return {
                device: { id, name, joinedAt: now, joinIp: input.ip, lastSeenAt: now, lastIp: input.ip, revokedAt: null },
                token: `${DEVICE_TOKEN_PREFIX}${id}.${credential}`
            };
        })();
    }

    // --- Joined computers -------------------------------------------------

    /** Resolves a device credential to an active computer, or null. */
    authenticateDevice(token: unknown, ip: string | null = null): JoinedDevice | null {
        const parts = splitToken(token, DEVICE_TOKEN_PREFIX);
        if (!parts) return null;
        const row = this.db().prepare('SELECT * FROM joined_devices WHERE id = ?').get(parts.id) as any;
        if (!row || row.revoked_at != null || !hashesEqual(row.credential_hash, sha256(parts.secret))) return null;
        const now = this.now();
        if (!row.last_seen_at || now - row.last_seen_at > LAST_SEEN_THROTTLE_MS || row.last_ip !== ip) {
            this.db().prepare('UPDATE joined_devices SET last_seen_at = ?, last_ip = ? WHERE id = ?').run(now, ip, row.id);
            row.last_seen_at = now;
            row.last_ip = ip;
        }
        return toDevice(row);
    }

    /**
     * Ties a public key to a joined computer. The first key stays: a different
     * one is refused, so a copied credential cannot swap the key.
     */
    registerDeviceKey(id: string, publicKeySha256: string): 'registered' | 'unchanged' | 'refused' {
        const db = this.db();
        const added = Number(db.prepare(
            'UPDATE joined_devices SET public_key_sha256 = ? WHERE id = ? AND public_key_sha256 IS NULL AND revoked_at IS NULL'
        ).run(publicKeySha256, id).changes ?? 0);
        if (added) return 'registered';
        return this.getDeviceKey(id) === publicKeySha256 ? 'unchanged' : 'refused';
    }

    /** Whether a joined computer that was not removed holds this key. */
    hasDeviceKey(publicKeySha256: string): boolean {
        return !!this.db().prepare('SELECT 1 FROM joined_devices WHERE public_key_sha256 = ? AND revoked_at IS NULL').get(publicKeySha256);
    }

    /** SHA-256 of the computer's public key, or null before it registered one. */
    getDeviceKey(id: string): string | null {
        return this.db().prepare('SELECT public_key_sha256 FROM joined_devices WHERE id = ? AND revoked_at IS NULL').get(id)?.public_key_sha256 ?? null;
    }

    getDevice(id: string): JoinedDevice | null {
        const row = this.db().prepare('SELECT * FROM joined_devices WHERE id = ?').get(id);
        return row ? toDevice(row) : null;
    }

    listDevices(): JoinedDevice[] {
        return this.db().prepare('SELECT * FROM joined_devices ORDER BY revoked_at IS NOT NULL, joined_at DESC').all().map(toDevice);
    }

    /** Revokes a computer and signs out every session on it. */
    revokeDevice(id: string, revokedBy: number | null): boolean {
        const db = this.db();
        const now = this.now();
        return db.transaction(() => {
            const changed = Number(db.prepare(
                'UPDATE joined_devices SET revoked_at = ?, revoked_by = ? WHERE id = ? AND revoked_at IS NULL'
            ).run(now, revokedBy, id).changes ?? 0);
            if (changed) {
                db.prepare(`UPDATE server_sessions SET revoked_at = ?, revoked_reason = 'device_revoked'
                    WHERE device_id = ? AND revoked_at IS NULL`).run(now, id);
            }
            return changed > 0;
        })();
    }

    // --- Sessions ---------------------------------------------------------

    /** A user's current role and status, read at refresh so changes apply. */
    getUser(id: number): { id: number; username: string; role: string; name: string; active: number } | null {
        return this.db().prepare('SELECT id, username, role, name, active FROM users WHERE id = ?').get(id) ?? null;
    }

    /**
     * Ends the session when its user was deactivated or removed, or their
     * password changed since sign-in, whichever path made the change.
     * Returns the user's current role while the session stays valid.
     */
    private checkSessionUser(db: SqlHandle, row: any): { ok: true; role: string } | { ok: false } {
        const user = db.prepare('SELECT active, role, password FROM users WHERE id = ?').get(row.user_id) as any;
        const reason = !user ? 'user_removed'
            : user.active !== 1 ? 'user_inactive'
                : !row.credential_stamp || !hashesEqual(row.credential_stamp, credentialStamp(user.password)) ? 'password_changed'
                    : null;
        if (reason) {
            db.prepare('UPDATE server_sessions SET revoked_at = ?, revoked_reason = ? WHERE id = ? AND revoked_at IS NULL')
                .run(this.now(), reason, row.id);
            return { ok: false };
        }
        return { ok: true, role: user.role };
    }

    createSession(input: { userId: number; deviceId: string | null; ip: string | null; facilityId?: number | null }) {
        const db = this.db();
        const user = db.prepare('SELECT password, role FROM users WHERE id = ?').get(input.userId) as any;
        if (!user) throw new Error('Unknown user');
        const now = this.now();
        const id = crypto.randomUUID();
        const secret = randomToken();
        const absolute = now + this.policy.absoluteMs;
        const expiresAt = Math.min(now + this.policy.idleMs, absolute);
        db.prepare(`
            INSERT INTO server_sessions (id, user_id, device_id, facility_id, refresh_hash, credential_stamp, ip, created_at, last_used_at, expires_at, absolute_expires_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, input.userId, input.deviceId, input.facilityId ?? null, sha256(secret), credentialStamp(user.password), input.ip, now, now, expiresAt, absolute);
        return {
            session: { id, userId: input.userId, role: user.role as string, deviceId: input.deviceId, facilityId: input.facilityId ?? null, expiresAt },
            refreshToken: `${REFRESH_TOKEN_PREFIX}${id}.${secret}`
        };
    }

    /** An active session by id, or null when revoked, expired, or its user changed. */
    getActiveSession(id: string): ServerSession | null {
        const db = this.db();
        const row = db.prepare('SELECT * FROM server_sessions WHERE id = ?').get(id) as any;
        if (!row || row.revoked_at != null || row.expires_at <= this.now()) return null;
        const user = this.checkSessionUser(db, row);
        return user.ok ? toSession(row, user.role) : null;
    }

    /**
     * Trades a refresh token for a new one (rotation). Presenting a refresh
     * token that was already rotated away means it leaked: the session is
     * revoked. The device must match the one the session was bound to.
     */
    refreshSession(token: unknown, deviceId: string | null, ip: string | null):
        { session: ServerSession; refreshToken: string } | { error: 'invalid' | 'reused' | 'expired' | 'device_mismatch' } {
        const parts = splitToken(token, REFRESH_TOKEN_PREFIX);
        if (!parts) return { error: 'invalid' };
        const db = this.db();
        const now = this.now();
        return db.transaction(() => {
            const row = db.prepare('SELECT * FROM server_sessions WHERE id = ?').get(parts.id) as any;
            if (!row || row.revoked_at != null) return { error: 'invalid' as const };
            if ((row.device_id ?? null) !== deviceId) return { error: 'device_mismatch' as const };
            if (!hashesEqual(row.refresh_hash, sha256(parts.secret))) {
                db.prepare(`UPDATE server_sessions SET revoked_at = ?, revoked_reason = 'refresh_reused' WHERE id = ?`).run(now, row.id);
                return { error: 'reused' as const };
            }
            if (row.expires_at <= now) return { error: 'expired' as const };
            const user = this.checkSessionUser(db, row);
            if (!user.ok) return { error: 'invalid' as const };
            const secret = randomToken();
            const expiresAt = Math.min(now + this.policy.idleMs, row.absolute_expires_at);
            db.prepare('UPDATE server_sessions SET refresh_hash = ?, last_used_at = ?, expires_at = ?, ip = ? WHERE id = ?')
                .run(sha256(secret), now, expiresAt, ip, row.id);
            return {
                session: toSession({ ...row, expires_at: expiresAt }, user.role),
                refreshToken: `${REFRESH_TOKEN_PREFIX}${row.id}.${secret}`
            };
        })();
    }

    /** Keeps a session through its own user's password change, which would otherwise end it. */
    keepSession(sessionId: string): void {
        const db = this.db();
        const user = db.prepare('SELECT u.password FROM server_sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?')
            .get(sessionId) as { password: string } | undefined;
        if (!user) return;
        db.prepare('UPDATE server_sessions SET credential_stamp = ? WHERE id = ? AND revoked_at IS NULL')
            .run(credentialStamp(user.password), sessionId);
    }

    /** Sets the session's active facility; the caller reissues the access token. */
    setSessionFacility(sessionId: string, facilityId: number | null): boolean {
        return Number(this.db().prepare('UPDATE server_sessions SET facility_id = ? WHERE id = ? AND revoked_at IS NULL')
            .run(facilityId, sessionId).changes ?? 0) > 0;
    }

    revokeSession(sessionId: string, reason = 'logout'): void {
        this.db().prepare('UPDATE server_sessions SET revoked_at = ?, revoked_reason = ? WHERE id = ? AND revoked_at IS NULL')
            .run(this.now(), reason, sessionId);
    }

    /** Signs a user out everywhere, e.g. after a password change or deactivation. */
    revokeUserSessions(userId: number, reason = 'user_revoked'): number {
        return Number(this.db().prepare('UPDATE server_sessions SET revoked_at = ?, revoked_reason = ? WHERE user_id = ? AND revoked_at IS NULL')
            .run(this.now(), reason, userId).changes ?? 0);
    }
}

// --- Restore -------------------------------------------------------------

/** A computer an admin removed, carried across a restore so it stays removed. */
export interface RemovedComputer {
    id: string;
    name: string;
    credential_hash: string;
    joined_at: number;
    join_ip: string | null;
    last_seen_at: number | null;
    last_ip: string | null;
    revoked_at: number;
    revoked_by: number | null;
}

/** A backup from before computers could join has none of these tables. */
function hasTable(db: SqlHandle, name: string): boolean {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

/** Read from the live database just before a restore replaces it. */
export function removedComputers(db: SqlHandle): RemovedComputer[] {
    if (!hasTable(db, 'joined_devices')) return [];
    return db.prepare(`
        SELECT id, name, credential_hash, joined_at, join_ip, last_seen_at, last_ip, revoked_at, revoked_by
        FROM joined_devices WHERE revoked_at IS NOT NULL
    `).all() as RemovedComputer[];
}

/**
 * A restored database remembers an earlier day: computers removed since then
 * would be joined again, and signed-out sessions and used join codes would
 * work again. Removals are carried over (also for computers the backup never
 * saw, so restoring another backup later cannot bring one back), every
 * session and waiting join code ends, and the session signing key is replaced.
 */
export function closeAccessAfterRestore(db: SqlHandle, removed: RemovedComputer[], now: number = Date.now()): void {
    if (!hasTable(db, 'joined_devices')) return;
    db.transaction(() => {
        const keep = db.prepare(`
            INSERT INTO joined_devices (id, name, credential_hash, joined_at, join_ip, last_seen_at, last_ip, revoked_at, revoked_by)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET revoked_at = excluded.revoked_at, revoked_by = excluded.revoked_by
        `);
        for (const d of removed) {
            keep.run(d.id, d.name, d.credential_hash, d.joined_at, d.join_ip, d.last_seen_at, d.last_ip, d.revoked_at, d.revoked_by);
        }
        endAllAccess(db, 'restored', now);
    })();
}

/** Ends every session and waiting join code, and replaces the session signing key. */
function endAllAccess(db: SqlHandle, reason: string, now: number): void {
    db.prepare('UPDATE server_sessions SET revoked_at = ?, revoked_reason = ? WHERE revoked_at IS NULL').run(now, reason);
    db.prepare('UPDATE join_codes SET revoked_at = ? WHERE revoked_at IS NULL AND used_at IS NULL').run(now);
    db.prepare('DELETE FROM server_secrets WHERE name = ?').run(SIGNING_KEY_SECRET);
}

function toDevice(row: any): JoinedDevice {
    return {
        id: row.id,
        name: row.name,
        joinedAt: row.joined_at,
        joinIp: row.join_ip ?? null,
        lastSeenAt: row.last_seen_at ?? null,
        lastIp: row.last_ip ?? null,
        revokedAt: row.revoked_at ?? null
    };
}

function toSession(row: any, role: string | null): ServerSession {
    return {
        id: row.id,
        userId: row.user_id,
        role,
        deviceId: row.device_id ?? null,
        facilityId: row.facility_id ?? null,
        expiresAt: row.expires_at
    };
}
