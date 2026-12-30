// Optional patient login, by Google or by a code sent to a mobile number, then a
// cookie session over the visits kept for that account. No number, email or
// Google ID is stored or logged; each is looked up by an HMAC (see AccountStore).
import * as crypto from 'node:crypto';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { DEFAULT_LIMITS, type DailyLimits } from './limits.js';
import type { GoogleSignIn } from './google.js';
import type { BookingLogEntry } from './log.js';
import type { AccountStore, AccountVisit, Booking, BookingStore, Clinic, ClinicStore, CodeSender } from './ports.js';
import { BOOKING_REF, indianMobile } from './validate.js';

export const LOGIN_POLICY = {
    codeTtlMs: 10 * 60 * 1000,
    /** The wait before another code can be sent to a number. */
    resendMs: 30 * 1000,
    triesPerCode: 5,
    sessionMs: 90 * 24 * 60 * 60 * 1000,
    /** Longer than a Google token is accepted for, so a used one stays refused. */
    usedTokenMs: 15 * 60 * 1000,
    /** Refused Google tokens from one address in an hour, after which none is checked. */
    refusalsPerAddress: 20,
    /** Visits from this device a first login may bring along. */
    importRefs: 20
};

export const SESSION_COOKIE = '__Host-nb_session';
/** A secret only this browser holds; Google is given its hash as the nonce. */
export const NONCE_COOKIE = '__Host-nb_nonce';
const nonceOf = (secret: string) => crypto.createHash('sha256').update(secret).digest('base64url');
const DAY = 24 * 60 * 60 * 1000;

/** CloudFront appends the address it saw; anything before it is the caller's own claim. */
const addressOf = (c: Context) => c.req.header('x-forwarded-for')?.split(',').pop()?.trim() || 'unknown';

export interface LoginDeps {
    store: AccountStore;
    /** Sends codes to mobile numbers; without it there is no mobile login. */
    sender?: CodeSender;
    google?: GoogleSignIn;
}

/** What the history keeps of a booking. */
export function accountVisit(booking: Booking, clinic: Clinic): AccountVisit {
    const [date, time] = booking.slotId ? booking.slotId.split('T') : [];
    return {
        ref: booking.ref,
        clinicId: booking.clinicId,
        clinicName: clinic.name,
        slug: clinic.slug || clinic.clinicId,
        ...(booking.visit ?? (date && time ? { date, time } : {})),
        status: booking.status,
        requestedAt: booking.createdAt
    };
}

export const hmac = (pepper: Uint8Array, value: string) => crypto.createHmac('sha256', pepper).update(value).digest('base64url');

/** The browser's phone digest, as web/src/lib/booking.ts makes it. */
const digestOf = (number: string) => crypto.createHash('sha256').update(`nalamdesk-booking-phone-v1|${number}`).digest('hex');

/** How an account is found: `subject` is the phone digest, or Google's user ID. */
export const identityKeyOf = (pepper: Uint8Array, provider: 'phone' | 'google', subject: string) => hmac(pepper, `login|${provider}|${subject}`);

/** The signed-in account, or null. A session ends with the account it was made for. */
export async function sessionOf(c: Context, store: AccountStore, pepper: Uint8Array, nowMs: number) {
    const token = getCookie(c, SESSION_COOKIE);
    if (!token || token.length > 64) return null;
    const tokenHash = hmac(pepper, `session|${token}`);
    const session = await store.session(tokenHash);
    if (!session || session.expiresAt <= nowMs || !(await store.hasAccount(session.accountId))) return null;
    return { accountId: session.accountId, tokenHash };
}

export function loginRoutes(deps: LoginDeps & {
    pepper: Uint8Array;
    limits?: DailyLimits;
    bookings: BookingStore;
    clinics: ClinicStore;
    /** The per-clinic key bookings hold, to check a visit is this number's. */
    phoneKey(clinicId: string, digest: string): string;
    nowMs(): number;
    log(entry: Omit<BookingLogEntry, 'ms'>, started: number): void;
}): Hono {
    const app = new Hono();
    const { store, pepper, nowMs, sender, google, limits = DEFAULT_LIMITS } = deps;
    const limit = bodyLimit({ maxSize: 2048, onError: (c) => c.json({ error: 'body_too_large' }, 413) });

    const read = async (c: Context): Promise<Record<string, unknown>> => {
        // JSON only: another site cannot send it with a patient's cookie without a preflight, which is refused.
        if (!c.req.header('content-type')?.startsWith('application/json')) return {};
        const body = await c.req.json().catch(() => null);
        return body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    };
    const done = (c: Context, path: string, started: number, status: number, body: Record<string, unknown>) => {
        deps.log({ route: 'login', path, status, ...(typeof body.error === 'string' ? { code: body.error } : {}) }, started);
        c.header('Cache-Control', 'no-store');
        return c.json(body, status as 200);
    };

    app.get('/api/login/options', (c) => {
        let secret = google ? getCookie(c, NONCE_COOKIE) : undefined;
        if (google) {
            // Kept if already there, so two open tabs agree.
            if (!secret || !/^[\w-]{43}$/.test(secret)) secret = crypto.randomBytes(32).toString('base64url');
            setCookie(c, NONCE_COOKIE, secret, { path: '/', secure: true, httpOnly: true, sameSite: 'Strict', maxAge: 60 * 60 });
        }
        return done(c, '/api/login/options', nowMs(), 200, {
            ...(sender ? { phone: sender.channel ?? 'sms' } : {}),
            ...(google && secret ? { google: google.clientId, nonce: nonceOf(secret) } : {})
        });
    });

    if (sender) app.post('/api/login/code', limit, async (c) => {
        const started = nowMs();
        const path = '/api/login/code';
        const number = indianMobile((await read(c)).phone);
        if (!number) return done(c, path, started, 400, { error: 'bad_number' });
        const key = identityKeyOf(pepper, 'phone', digestOf(number));
        const day = Math.floor(started / DAY);
        const until = (day + 2) * DAY;
        const tooMany = () => done(c, path, started, 429, { error: 'too_many_codes' });
        // The address first, so one caller at its limit cannot disturb another number's waiting code.
        if (!(await store.count(`address#${hmac(pepper, `${day}|${addressOf(c)}`)}`, limits.codesPerAddress, until))) return tooMany();
        const code = crypto.randomInt(1_000_000).toString().padStart(6, '0');
        const hash = hmac(pepper, `code|${key}|${code}`);
        if (!(await store.putCode(key, hash, started, started - LOGIN_POLICY.resendMs, started + LOGIN_POLICY.codeTtlMs))) {
            return done(c, path, started, 429, { error: 'wait' });
        }
        if (!(await store.count(`number#${day}#${key}`, limits.codesPerNumber, until))
            || !(await store.count(`site#${day}`, limits.codes, until))) {
            await store.deleteCode(key);
            return tooMany();
        }
        try {
            await sender.send(number, code);
        } catch (error) {
            // The error's name only: its message can carry the number.
            console.warn(JSON.stringify({ msg: 'login code not sent', error: (error as Error).name }));
            await store.deleteCode(key);
            return done(c, path, started, 503, { error: 'sms_unavailable' });
        }
        return done(c, path, started, 200, { sent: true, channel: sender.channel ?? 'sms', resendInSeconds: LOGIN_POLICY.resendMs / 1000 });
    });

    /**
     * Brings this device's earlier visits into the history. With a mobile number,
     * those booked with it; with Google, those no other account holds.
     */
    const bringAlong = async (accountId: string, refs: unknown, digest?: string) => {
        const wanted = Array.isArray(refs)
            ? [...new Set(refs.filter((ref): ref is string => typeof ref === 'string' && BOOKING_REF.test(ref)))].slice(0, LOGIN_POLICY.importRefs)
            : [];
        for (const ref of wanted) {
            const booking = await deps.bookings.get(ref);
            if (!booking || booking.expiresAt <= nowMs()) continue;
            if (digest) {
                if (booking.phoneKey !== deps.phoneKey(booking.clinicId, digest)) continue;
            } else if (booking.accountId && booking.accountId !== accountId && (await store.hasAccount(booking.accountId))) continue;
            const clinic = await deps.clinics.get(booking.clinicId);
            if (!clinic) continue;
            if (!(await deps.bookings.link(ref, accountId, booking.accountId))) continue;
            await store.putVisit(accountId, accountVisit(booking, clinic));
        }
    };

    // Held in memory, so that junk costs neither a signature check nor a write.
    const refusals = new Map<string, { count: number; until: number }>();
    const refusalsFrom = (address: string, now: number) => {
        const entry = refusals.get(address);
        if (entry && entry.until > now) return entry;
        if (refusals.size >= 1000) refusals.clear();
        const fresh = { count: 0, until: now + 60 * 60 * 1000 };
        refusals.set(address, fresh);
        return fresh;
    };

    const openSession = async (c: Context, accountId: string, started: number) => {
        const token = crypto.randomBytes(32).toString('base64url');
        await store.putSession(hmac(pepper, `session|${token}`), { accountId, expiresAt: started + LOGIN_POLICY.sessionMs });
        setCookie(c, SESSION_COOKIE, token, { path: '/', secure: true, httpOnly: true, sameSite: 'Strict', maxAge: LOGIN_POLICY.sessionMs / 1000 });
    };

    if (sender) app.post('/api/login', limit, async (c) => {
        const started = nowMs();
        const path = '/api/login';
        const body = await read(c);
        const number = indianMobile(body.phone);
        const code = body.code;
        if (!number || typeof code !== 'string' || !/^[0-9]{6}$/.test(code)) return done(c, path, started, 400, { error: 'bad_request' });
        const digest = digestOf(number);
        const key = identityKeyOf(pepper, 'phone', digest);
        const expected = await store.takeCodeTry(key, LOGIN_POLICY.triesPerCode, started);
        if (!expected) return done(c, path, started, 410, { error: 'code_expired' });
        const given = hmac(pepper, `code|${key}|${code}`);
        const right = given.length === expected.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
        if (!right || !(await store.useCode(key, expected))) return done(c, path, started, 403, { error: 'wrong_code' });
        const accountId = await store.signIn(key, crypto.randomUUID(), started);
        await bringAlong(accountId, body.refs, digest);
        await openSession(c, accountId, started);
        return done(c, path, started, 200, { loggedIn: true });
    });

    if (google) app.post('/api/login/google', bodyLimit({ maxSize: 8192, onError: (c) => c.json({ error: 'body_too_large' }, 413) }), async (c) => {
        const started = nowMs();
        const path = '/api/login/google';
        const body = await read(c);
        if (typeof body.credential !== 'string') return done(c, path, started, 400, { error: 'bad_request' });
        const refused = refusalsFrom(addressOf(c), started);
        if (refused.count >= LOGIN_POLICY.refusalsPerAddress) return done(c, path, started, 429, { error: 'too_many_signins' });
        // Only the browser that was given the nonce can use the token made with it.
        const secret = getCookie(c, NONCE_COOKIE);
        const subject = secret ? await google.subject(body.credential, nonceOf(secret)) : null;
        if (!subject) {
            refused.count++;
            return done(c, path, started, 403, { error: 'google_refused' });
        }
        // Each token signs in once, so a copied one is no use. Keyed by the signed
        // part: the signature's text can be respelled without breaking it.
        const signed = body.credential.slice(0, body.credential.lastIndexOf('.'));
        if (!(await store.count(`token#${hmac(pepper, signed)}`, 1, started + LOGIN_POLICY.usedTokenMs))) {
            return done(c, path, started, 403, { error: 'google_refused' });
        }
        const day = Math.floor(started / DAY);
        if (!(await store.count(`google#${hmac(pepper, `${day}|${addressOf(c)}`)}`, limits.signInsPerAddress, (day + 2) * DAY))) {
            return done(c, path, started, 429, { error: 'too_many_signins' });
        }
        const accountId = await store.signIn(identityKeyOf(pepper, 'google', subject), crypto.randomUUID(), started);
        await bringAlong(accountId, body.refs);
        await openSession(c, accountId, started);
        return done(c, path, started, 200, { loggedIn: true });
    });

    const signedIn = (c: Context) => sessionOf(c, store, pepper, nowMs());
    const forget = (c: Context) => deleteCookie(c, SESSION_COOKIE, { path: '/', secure: true });

    app.get('/api/me', async (c) => {
        const started = nowMs();
        const me = await signedIn(c);
        if (!me) return done(c, '/api/me', started, 401, { error: 'logged_out' });
        const visits = (await store.visits(me.accountId)).sort((a, b) => b.requestedAt - a.requestedAt);
        // Statuses read as the status page gives them: `Accepted`, not `accepted`.
        return done(c, '/api/me', started, 200, { visits: visits.map((v) => ({ ...v, status: v.status.charAt(0).toUpperCase() + v.status.slice(1) })) });
    });

    app.post('/api/logout', limit, async (c) => {
        const started = nowMs();
        await read(c);
        const me = await signedIn(c);
        if (me) await store.deleteSession(me.tokenHash);
        forget(c);
        return done(c, '/api/logout', started, 200, { loggedIn: false });
    });

    app.post('/api/me/delete', limit, async (c) => {
        const started = nowMs();
        const path = '/api/me/delete';
        if ((await read(c)).confirm !== true) return done(c, path, started, 400, { error: 'bad_request' });
        const me = await signedIn(c);
        if (!me) return done(c, path, started, 401, { error: 'logged_out' });
        await store.deleteAccount(me.accountId);
        await store.deleteSession(me.tokenHash);
        forget(c);
        return done(c, path, started, 200, { deleted: true });
    });

    return app;
}
