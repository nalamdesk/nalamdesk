// Password and recovery code changes for people signed in to NalamDesk Server.
// The single-PC app does the same over IPC; the desktop's own LAN server, which
// may be plain HTTP, serves none of this.

import * as argon2 from 'argon2';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { CredentialRotationService } from '../main/services/CredentialRotationService';
import type { DatabaseService } from '../main/services/DatabaseService';
import type { ServerAuthStore, ServerSession } from './auth-store';
import { SlidingWindowLimiter } from './rate-limit';

/** A new recovery code takes over only once the admin confirms it was saved. */
export interface RecoveryCodes {
    regenerate(): Promise<string>;
    confirm(code: string): Promise<void>;
}

export interface AccountOptions {
    /** Absent where the vault cannot hold a code waiting to be confirmed. */
    recovery?: RecoveryCodes;
}

/** What `nalamdesk-server init` asks of an admin's password. */
export const SERVER_ADMIN_PASSWORD_MIN_LENGTH = 12;

const MAX_WRONG_PASSWORDS = 5;
const WINDOW_MS = 15 * 60_000;

/** Refusals the screens explain. None is a 401: clients read that as a session that ended. */
const REFUSALS: Readonly<Record<string, number>> = {
    INVALID_CREDENTIALS: 400,
    ADMIN_PASSWORD_REQUIRED: 400,
    PASSWORD_TOO_SHORT: 400,
    PASSWORD_UNCHANGED: 400,
    USE_SELF_PASSWORD_CHANGE: 400,
    ACCESS_DENIED: 404,
    FORBIDDEN: 403,
    CREDENTIAL_CHANGED_CONCURRENTLY: 409,
    NO_PENDING_RECOVERY_CODE: 409,
    INVALID_RECOVERY_ACK: 409
};

interface AccountContext {
    db: DatabaseService;
    store: () => ServerAuthStore;
    now: () => number;
    audit: (action: string, userId: number, details: string) => void;
    adminOnly: (handler: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>) =>
        (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
}

interface Caller {
    userId: number;
    session: ServerSession;
}

/**
 * Checked before a data call runs. Returns the arguments to run it with, or
 * null once it has answered with a refusal.
 */
export type AdminGrantGuard = (method: string, args: unknown[], request: FastifyRequest, reply: FastifyReply) => Promise<unknown[] | null>;

const PASSED = Symbol('passed');

const text = (value: unknown): string => typeof value === 'string' ? value : '';

/** A password change cut off part way is undone before the next sign-in. */
export function reconcileCredentialRotation(db: DatabaseService): void {
    const rotation = new CredentialRotationService();
    rotation.setDb((db as any).rawDb());
    rotation.reconcileInterruptedRotation();
}

/** Registers the routes inside the signed-in scope of the API. */
export function registerAccountRoutes(app: FastifyInstance, options: AccountOptions, context: AccountContext): AdminGrantGuard {
    const wrongPasswords = new SlidingWindowLimiter(MAX_WRONG_PASSWORDS, WINDOW_MS, context.now);

    const rotation = () => {
        const service = new CredentialRotationService();
        service.setDb((context.db as any).rawDb());
        return service;
    };
    const userRow = (userId: number): { password: string; role: string } =>
        (context.db as any).rawDb().prepare('SELECT password, role FROM users WHERE id = ? AND active = 1').get(userId);
    const tooShortForAdmin = (userId: number, password: string): boolean =>
        userRow(userId)?.role === 'admin' && password.length < SERVER_ADMIN_PASSWORD_MIN_LENGTH;

    // A wrong password is counted only after its slow check, so checks for one
    // person run one at a time: requests sent together get no extra tries.
    const turns = new Map<number, Promise<unknown>>();
    const inTurn = async (userId: number, task: () => Promise<unknown>): Promise<unknown> => {
        const turn = (turns.get(userId) ?? Promise.resolve()).catch(() => undefined).then(task);
        turns.set(userId, turn);
        try {
            return await turn;
        } finally {
            if (turns.get(userId) === turn) turns.delete(userId);
        }
    };

    /** Runs `work` for a signed-in person, within the limit on wrong passwords and fenced against a restore. */
    const signedIn = (work: (caller: Caller, body: Record<string, unknown>, request: FastifyRequest) => Promise<unknown>) =>
        async (request: FastifyRequest, reply: FastifyReply) => {
            const session: ServerSession | null = (request as any).auth?.session ?? null;
            if (!session) return reply.code(403).send({ error: 'FORBIDDEN' });
            return inTurn(session.userId, () => limitedWork(session, request, reply, work));
        };

    const limitedWork = async (
        session: ServerSession,
        request: FastifyRequest,
        reply: FastifyReply,
        work: (caller: Caller, body: Record<string, unknown>, request: FastifyRequest) => Promise<unknown>
    ) => {
        const key = `user:${session.userId}`;
        const limited = wrongPasswords.check(key);
        if (!limited.allowed) {
            return reply.code(429).header('retry-after', String(limited.retryAfterSec))
                .send({ error: 'TOO_MANY_ATTEMPTS', retryAfterSec: limited.retryAfterSec });
        }
        try {
            context.db.beginWork();
        } catch (error: any) {
            if (error?.message === 'RESTORE_IN_PROGRESS') return reply.code(503).send({ error: 'RESTORE_IN_PROGRESS' });
            throw error;
        }
        try {
            return await work({ userId: session.userId, session }, (request.body ?? {}) as Record<string, unknown>, request);
        } catch (error: any) {
            const status = REFUSALS[error?.message];
            if (!status) throw error;
            if (error.message === 'INVALID_CREDENTIALS') wrongPasswords.record(key);
            return reply.code(status).send({ error: error.message });
        } finally {
            context.db.endWork();
        }
    };

    app.post('/api/auth/password', signedIn(async ({ userId, session }, body) => {
        const next = text(body['newPassword']);
        if (tooShortForAdmin(userId, next)) throw new Error('PASSWORD_TOO_SHORT');
        await rotation().changeOwnPassword(userId, text(body['currentPassword']), next);
        // The change signs this person out everywhere else; here they stay signed in.
        context.store().keepSession(session.id);
        return { success: true };
    }));

    app.post('/api/admin/users/:id/password', context.adminOnly(signedIn(async ({ userId }, body, request) => {
        const target = Number((request.params as { id: string }).id);
        const temporary = text(body['temporaryPassword']);
        // Only the screens ask for the change, so a temporary password works as it is.
        if (tooShortForAdmin(target, temporary)) throw new Error('PASSWORD_TOO_SHORT');
        await rotation().resetUserPassword(userId, text(body['adminPassword']), target, temporary);
        context.store().revokeUserSessions(target, 'password_changed');
        return { success: true };
    })));

    const adminFlags = (userId: unknown): { active: number; org_admin: number } | undefined =>
        (context.db as any).rawDb().prepare('SELECT active, org_admin FROM users WHERE id = ?').get(Number(userId));

    /** Whether this data call would give someone admin access they do not have now. */
    const makesAdmin = (method: string, input: Record<string, unknown>): boolean => {
        if (method === 'saveUser') {
            const current = input['id'] ? adminFlags(input['id']) : undefined;
            // Deactivating someone keeps their admin flag, so making them active gives it back.
            if (current?.org_admin === 1) return current.active !== 1 && ![0, false, '0'].includes(input['active'] as never);
            return String(input['role'] ?? '').trim().toLowerCase() === 'admin';
        }
        if (method !== 'setOrgAdmin') return false;
        const wanted = input['orgAdmin'];
        const current = adminFlags(input['userId']);
        return (wanted === true || wanted === 1 || wanted === '1') && !(current?.active === 1 && current.org_admin === 1);
    };

    // Without this, anyone holding an admin's session could make a second admin
    // with a password of their choosing, and pass every password prompt as them.
    const guardAdminGrant: AdminGrantGuard = async (method, args, request, reply) => {
        const first = args[0];
        if (!first || typeof first !== 'object') return args;
        const { adminPassword, ...input } = first as Record<string, unknown>;
        const cleared = [input, ...args.slice(1)];
        if (!makesAdmin(method, input)) return cleared;
        const outcome = await signedIn(async ({ userId }) => {
            if (!context.db.isOrgAdmin(userId)) throw new Error('FORBIDDEN');
            if (method === 'saveUser' && !input['id'] && text(input['password']).length < SERVER_ADMIN_PASSWORD_MIN_LENGTH) {
                throw new Error('PASSWORD_TOO_SHORT');
            }
            if (!text(adminPassword)) throw new Error('ADMIN_PASSWORD_REQUIRED');
            const user = userRow(userId);
            if (!user || !await argon2.verify(user.password, text(adminPassword))) throw new Error('INVALID_CREDENTIALS');
            return PASSED;
        })(request, reply);
        return outcome === PASSED ? cleared : null;
    };

    const recovery = options.recovery;
    if (!recovery) return guardAdminGrant;

    app.post('/api/admin/recovery-code', context.adminOnly(signedIn(async ({ userId }, body) => {
        const user = userRow(userId);
        if (!user || !await argon2.verify(user.password, text(body['password']))) throw new Error('INVALID_CREDENTIALS');
        const recoveryCode = await recovery.regenerate();
        context.audit('RECOVERY_CODE_NEW', userId, 'Made a new recovery code');
        return { recoveryCode };
    })));

    app.post('/api/admin/recovery-code/confirm', context.adminOnly(signedIn(async ({ userId }, body) => {
        await recovery.confirm(text(body['recoveryCode']).trim().toUpperCase());
        context.audit('RECOVERY_CODE_CONFIRMED', userId, 'Confirmed a new recovery code; the old one no longer opens new backups');
        return { success: true };
    })));
    return guardAdminGrant;
}
