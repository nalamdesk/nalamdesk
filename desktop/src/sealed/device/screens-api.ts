/**
 * What NalamDesk's screens ask a server, answered on the device: the routes
 * `ServerClient` uses, so the screens run unchanged. The role rules are the
 * staff session's; nothing here reads the records around them.
 */
import { LoginLimiter } from '../../server/rate-limit';
import type { TransportRequest, TransportResponse } from '../../shared/server-client';
import { MIN_SUPPORTED_PROTOCOL, PROTOCOL_VERSION } from '../../shared/protocol';
import { hex } from '../../shared/sealed/bytes';
import { fingerprint, type StaffSession } from './staff';

const SESSION_SECONDS = 8 * 60 * 60;
const NOT_YET = 'Not available for hosted organisations yet';

/** Refusals the screens explain, and the status each has on a server. */
const REFUSALS: Readonly<Record<string, number>> = {
    INVALID_CREDENTIALS: 400, ADMIN_PASSWORD_REQUIRED: 400, PASSWORD_TOO_SHORT: 400, PASSWORD_UNCHANGED: 400,
    FORBIDDEN: 403, NO_FACILITY_ACCESS: 403, ACCESS_DENIED: 404
};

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

/** A sign-in as it is kept for a reload: the refresh token only as a fingerprint. */
export interface KeptSession {
    refresh: string;
    userId: number;
    facilityId: number;
    stamp: string;
    expires: number;
}

export interface SessionKeeper {
    load(): Promise<KeptSession | null>;
    save(kept: KeptSession | null): Promise<void>;
}

const inMemory = (): SessionKeeper => {
    let kept: KeptSession | null = null;
    return { load: async () => kept, save: async (next) => { kept = next; } };
};

const random = () => hex(globalThis.crypto.getRandomValues(new Uint8Array(24)));

export function screensApi(staff: StaffSession, now: () => number = Date.now, keeper: SessionKeeper = inMemory()) {
    const limiter = new LoginLimiter({ now });
    /**
     * Held by the page that signed in. A reload loses them here, and the page's
     * refresh token then brings the sign-in back from what the keeper has. Every
     * refresh is checked against that, so a password reset from elsewhere ends
     * the session here too.
     */
    let token: string | null = null;
    let refreshToken: string | null = null;

    const session = async () => {
        token = random();
        const { userId, facilityId } = staff.current!;
        await keeper.save({
            refresh: await fingerprint(refreshToken!), userId, facilityId,
            stamp: await staff.stamp(), expires: now() + SESSION_SECONDS * 1000
        });
        return { token, refreshToken, expiresIn: SESSION_SECONDS };
    };

    const end = async () => {
        token = refreshToken = null;
        await keeper.save(null);
    };

    async function refresh(presented: unknown): Promise<TransportResponse> {
        const expired = () => answer(401, { error: 'SESSION_EXPIRED' });
        if (typeof presented !== 'string' || !presented) return expired();
        const kept = await keeper.load();
        if (!kept || kept.expires <= now() || kept.refresh !== await fingerprint(presented)) return expired();
        if (!await staff.restore(kept.userId, kept.facilityId, kept.stamp)) return expired();
        refreshToken = presented;
        return answer(200, await session());
    }

    async function login(username: unknown, password: unknown): Promise<TransportResponse> {
        if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
            return answer(400, { error: 'Invalid input' });
        }
        await end();
        // Counted together however it is typed, as every spelling opens the same account.
        const counted = username.trim().toLowerCase();
        const limited = limiter.check('device', counted);
        if (!limited.allowed) {
            return answer(429, { error: 'TOO_MANY_ATTEMPTS', retryAfterSec: limited.retryAfterSec },
                { 'retry-after': String(limited.retryAfterSec) });
        }
        try {
            await staff.signIn(username, password, undefined, true);
        } catch (error: any) {
            if (error?.message === 'This account has no access') return answer(403, { error: 'NO_FACILITY_ACCESS' });
            if (error?.message !== 'Wrong username or password') return refusal(error);
            limiter.recordFailure('device', counted);
            await staff.recordFailedSignIn(username);
            return answer(401, { error: 'Invalid credentials' });
        }
        limiter.recordSuccess('device', counted);
        refreshToken = random();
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
                // A token from before the new password is worth nothing afterwards.
                refreshToken = random();
                return answer(200, { success: true, ...await session() });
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

            if (request.method === 'POST' && path === '/api/auth/refresh') return await refresh(body?.refreshToken);
            const signedIn = !!token && !!staff.current;
            if (!signedIn || request.headers['authorization'] !== `Bearer ${token}`) return answer(401, { error: 'UNAUTHORIZED' });
            if (request.method === 'POST' && path === '/api/auth/logout') {
                await end();
                staff.signOut();
                return answer(200, { success: true });
            }
            return await route(request.method, path, body);
        } catch (error) {
            return refusal(error);
        }
    };
}
