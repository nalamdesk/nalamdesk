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

const text = (value: unknown): string => typeof value === 'string' ? value : '';

/** A password change cut off part way is undone before the next sign-in. */
export function reconcileCredentialRotation(db: DatabaseService): void {
    const rotation = new CredentialRotationService();
    rotation.setDb((db as any).rawDb());
    rotation.reconcileInterruptedRotation();
}

/** Registers the routes inside the signed-in scope of the API. */
export function registerAccountRoutes(app: FastifyInstance, options: AccountOptions, context: AccountContext): void {
    const wrongPasswords = new SlidingWindowLimiter(MAX_WRONG_PASSWORDS, WINDOW_MS, context.now);

    const rotation = () => {
        const service = new CredentialRotationService();
        service.setDb((context.db as any).rawDb());
        return service;
    };
    const userRow = (userId: number): { password: string; role: string } =>
        (context.db as any).rawDb().prepare('SELECT password, role FROM users WHERE id = ? AND active = 1').get(userId);

    /** Runs `work` for a signed-in person, within the limit on wrong passwords and fenced against a restore. */
    const signedIn = (work: (caller: Caller, body: Record<string, unknown>, request: FastifyRequest) => Promise<unknown>) =>
        async (request: FastifyRequest, reply: FastifyReply) => {
            const session: ServerSession | null = (request as any).auth?.session ?? null;
            if (!session) return reply.code(403).send({ error: 'FORBIDDEN' });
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
        if (userRow(userId)?.role === 'admin' && next.length < SERVER_ADMIN_PASSWORD_MIN_LENGTH) throw new Error('PASSWORD_TOO_SHORT');
        await rotation().changeOwnPassword(userId, text(body['currentPassword']), next);
        // The change signs this person out everywhere else; here they stay signed in.
        context.store().keepSession(session.id);
        return { success: true };
    }));

    app.post('/api/admin/users/:id/password', context.adminOnly(signedIn(async ({ userId }, body, request) => {
        const target = Number((request.params as { id: string }).id);
        await rotation().resetUserPassword(userId, text(body['adminPassword']), target, text(body['temporaryPassword']));
        context.store().revokeUserSessions(target, 'password_changed');
        return { success: true };
    })));

    const recovery = options.recovery;
    if (!recovery) return;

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
}
