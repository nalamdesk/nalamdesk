/**
 * What NalamDesk's screens ask a server, answered on the device: the routes
 * `ServerClient` uses, so the screens run unchanged. The role rules are the
 * staff session's; nothing here reads the records around them.
 */
import { LoginLimiter } from '../../server/rate-limit';
import type { TransportRequest, TransportResponse } from '../../shared/server-client';
import { MIN_SUPPORTED_PROTOCOL, PROTOCOL_VERSION } from '../../shared/protocol';
import { hex } from '../../shared/sealed/bytes';
import type { StaffSession } from './staff';

const SESSION_SECONDS = 8 * 60 * 60;
const NOT_YET = 'Not available with sealed records yet';

/** Refusals the screens explain, and the status each has on a server. */
const REFUSALS: Readonly<Record<string, number>> = {
    INVALID_CREDENTIALS: 400, ADMIN_PASSWORD_REQUIRED: 400, PASSWORD_TOO_SHORT: 400, PASSWORD_UNCHANGED: 400,
    FORBIDDEN: 403, NO_FACILITY_ACCESS: 403, ACCESS_DENIED: 404
};

/**
 * What lets a reloaded page stay signed in. It is kept on the device; the token
 * itself stays with the tab, so closing the tab ends the session.
 */
export interface KeptSession {
    token: string;
    password: string;
    userId: number;
    facilityId: number;
    expiresAt: number;
}

export interface SessionKeep {
    load(): Promise<KeptSession | null>;
    save(session: KeptSession | null): Promise<void>;
}

const digest = async (text: string) =>
    hex(new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))));

const answer = (status: number, body: unknown, headers: Record<string, string> = {}): TransportResponse =>
    ({ status, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body ?? null) });

const refusal = (error: any): TransportResponse => {
    const message = String(error?.message ?? error);
    if (message === 'Sign in first') return answer(401, { error: 'UNAUTHORIZED' });
    if (message === 'Your role does not allow that') return answer(403, { error: 'Forbidden' });
    if (message.startsWith('Use a password of at least')) return answer(400, { error: 'PASSWORD_TOO_SHORT' });
    if (message.startsWith('Method not implemented')) return answer(404, { error: NOT_YET });
    return answer(REFUSALS[message] ?? 500, { error: message });
};

export function screensApi(staff: StaffSession, now: () => number = Date.now, keep?: SessionKeep) {
    const limiter = new LoginLimiter({ now });
    /** One secret per sign-in, held by the tab that signed in. */
    let token: string | null = null;
    /** Whose it is: it answers for nobody else who signs in on this device. */
    let owner: number | null = null;
    let resuming: Promise<void> | null = null;

    /** Notes who is signed in, so that the same tab can carry on after a reload. */
    async function remember(): Promise<void> {
        const who = staff.current;
        if (!keep || !token || !who) return;
        await keep.save({
            token: await digest(token), password: await digest(await staff.passwordStamp()), ...who,
            expiresAt: now() + SESSION_SECONDS * 1000
        });
    }

    async function takeUp(presented: string): Promise<void> {
        const kept = await keep?.load();
        if (!kept || kept.expiresAt <= now() || kept.token !== await digest(presented)) return;
        if (await staff.resume(kept, async (stamp) => await digest(stamp) === kept.password)) {
            token = presented;
            owner = kept.userId;
        }
    }

    /** After a reload this worker is new: the tab's own token signs it back in. */
    async function resume(presented: unknown): Promise<void> {
        if (token || typeof presented !== 'string' || !presented) return;
        resuming ??= takeUp(presented).finally(() => { resuming = null; });
        await resuming;
    }

    const session = async () => {
        token ??= hex(globalThis.crypto.getRandomValues(new Uint8Array(24)));
        owner = staff.current!.userId;
        await remember();
        return { token, refreshToken: token, expiresIn: SESSION_SECONDS };
    };

    async function login(username: unknown, password: unknown): Promise<TransportResponse> {
        if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
            return answer(400, { error: 'Invalid input' });
        }
        token = null;
        const limited = limiter.check('device', username);
        if (!limited.allowed) {
            return answer(429, { error: 'TOO_MANY_ATTEMPTS', retryAfterSec: limited.retryAfterSec },
                { 'retry-after': String(limited.retryAfterSec) });
        }
        try {
            await staff.signIn(username, password, undefined, true);
        } catch (error: any) {
            if (error?.message === 'This account has no access') return answer(403, { error: 'NO_FACILITY_ACCESS' });
            if (error?.message !== 'Wrong username or password') return refusal(error);
            limiter.recordFailure('device', username);
            await staff.recordFailedSignIn(username);
            return answer(401, { error: 'Invalid credentials' });
        }
        limiter.recordSuccess('device', username);
        return answer(200, { ...await session(), ...await staff.profile() });
    }

    async function route(method: string, path: string, body: any): Promise<TransportResponse> {
        if (method === 'POST' && path.startsWith('/api/ipc/')) {
            if (!Array.isArray(body)) return answer(400, { error: 'Invalid args: expected array' });
            return answer(200, await staff.call(decodeURIComponent(path.slice('/api/ipc/'.length)), body));
        }
        const reset = /^\/api\/admin\/users\/(\d+)\/password$/.exec(path);
        if (method === 'POST' && reset) {
            await staff.resetPasswordById(Number(reset[1]), String(body?.adminPassword ?? ''), String(body?.temporaryPassword ?? ''));
            return answer(200, { success: true });
        }
        switch (`${method} ${path}`) {
            case 'GET /api/auth/facilities': {
                const { facilityId, facilities } = await staff.profile();
                return answer(200, { facilityId, facilities });
            }
            case 'POST /api/auth/facility': {
                const moved = await staff.switchFacility(Number(body?.facilityId));
                return answer(200, { ...await session(), ...moved });
            }
            case 'POST /api/auth/password':
                await staff.changeOwnPassword(String(body?.currentPassword ?? ''), String(body?.newPassword ?? ''));
                await remember();
                return answer(200, { success: true });
            default:
                return answer(404, { error: NOT_YET });
        }
    }

    return async function handle(request: TransportRequest): Promise<TransportResponse> {
        const path = request.path.split('?')[0];
        let body: any;
        try {
            body = request.body ? JSON.parse(request.body) : undefined;
        } catch {
            return answer(400, { error: 'Invalid input' });
        }
        try {
            if (request.method === 'GET' && path === '/api/server/hello') {
                return answer(200, {
                    product: 'NalamDesk', protocol: PROTOCOL_VERSION, minProtocol: MIN_SUPPORTED_PROTOCOL,
                    serverVersion: 'sealed', requireDevice: false, tls: null
                });
            }
            if (request.method === 'POST' && path === '/api/auth/login') return await login(body?.username, body?.password);

            const bearer = /^Bearer (.+)$/.exec(request.headers['authorization'] ?? '')?.[1];
            await resume(path === '/api/auth/refresh' ? body?.refreshToken : bearer);
            const signedIn = !!token && staff.current?.userId === owner;
            if (request.method === 'POST' && path === '/api/auth/refresh') {
                if (!signedIn || body?.refreshToken !== token) return answer(401, { error: 'SESSION_EXPIRED' });
                return answer(200, await session());
            }
            if (!signedIn || request.headers['authorization'] !== `Bearer ${token}`) return answer(401, { error: 'UNAUTHORIZED' });
            if (request.method === 'POST' && path === '/api/auth/logout') {
                token = null;
                staff.signOut();
                await keep?.save(null);
                return answer(200, { success: true });
            }
            return await route(request.method, path, body);
        } catch (error) {
            return refusal(error);
        }
    };
}
