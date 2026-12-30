import * as crypto from 'node:crypto';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import { directoryRoutes, type ReviewDeps } from './directory.js';
import { accountVisit, identityKeyOf, loginRoutes, sessionOf, type LoginDeps } from './login.js';
import type { DailyLimits } from './limits.js';
import { stdoutLogger, type BookingLogEntry, type BookingLogger } from './log.js';
import type {
    ActiveDevices,
    Booking,
    BookingStatus,
    BookingStore,
    Clinic,
    ClinicStore,
    DeviceAuthenticator,
    DirectoryStore,
    Doorbell,
    Mailbox,
    SlotStore
} from './ports.js';
import {
    addDays,
    BOOKING_REF,
    CLINIC_ID,
    cleanText,
    isCalendarDate,
    isSealedEnvelope,
    isX25519PublicKey,
    LIMITS,
    MAX_SLUGS,
    optionalHours,
    optionalPhone,
    optionalText,
    PHONE_DIGEST,
    RESERVED_SLUGS,
    slotIdOf,
    SLUG,
    slugify,
    TIME
} from './validate.js';
import { cleanArea } from './places.js';

export interface BookingDeps {
    clinics: ClinicStore;
    slots: SlotStore;
    directory: DirectoryStore;
    /** Who may publish listings. Without it there are no review routes. */
    review?: ReviewDeps;
    bookings: BookingStore;
    /** Optional patient login. Without it there are no login routes and no history is kept. */
    login?: LoginDeps;
    /** The daily caps in force. The fallbacks apply without them. */
    limits?: DailyLimits;
    devices: DeviceAuthenticator;
    activeDevices: ActiveDevices;
    mailbox: Mailbox;
    doorbell: Doorbell;
    /** Server secret that turns the browser's phone digest into a per-clinic key. */
    phonePepper: Uint8Array;
    /** Addresses of the hosted app, whose pages may call the clinic routes from a browser. */
    webOrigins?: string[];
    logger?: BookingLogger;
    nowMs?: () => number;
}

export const POLICY = {
    /** Sealed requests live in the mailbox this long; holds and status records match it. */
    requestTtlMs: 48 * 60 * 60 * 1000,
    maxOpenPerPhone: 2,
    /** Public directory and slot responses are cached at CloudFront this long. */
    publicCacheSeconds: 30,
    /** Without an IoT Core presence event, a desktop seen this recently counts as online. */
    onlineWindowMs: 5 * 60 * 1000,
    slotDays: 14,
    /** How many of a clinic's next open times the directory shows. */
    nextSlots: 3,
    /** A confirmed visit's status record is never kept longer than this. */
    maxVisitKeepMs: 90 * 24 * 60 * 60 * 1000
};

/** India Standard Time calendar date; clinics and patients are all in IST. */
export function istDate(nowMs: number): string {
    return new Date(nowMs + 330 * 60 * 1000).toISOString().slice(0, 10);
}

/** When a confirmed visit's status record may go: the end of the day after the visit, IST. */
export function visitExpiry(date: string): number {
    return Date.parse(`${addDays(date, 2)}T00:00:00+05:30`);
}

/** `2026-10-20T10:00` -> its date and time. */
function slotParts(slotId: string | null): { date: string; time: string } | null {
    if (!slotId) return null;
    const [date, time] = slotId.split('T') as [string, string];
    return { date, time };
}

const STATUS_LABEL: Record<BookingStatus, string> = {
    requested: 'Requested',
    accepted: 'Accepted',
    declined: 'Declined',
    cancelled: 'Cancelled'
};

function refuse(c: Context, status: number, code: string, extra: Record<string, unknown> = {}): Response {
    return c.json({ error: code, ...extra }, status as 400);
}

function noStore(c: Context): void {
    c.header('Cache-Control', 'no-store');
}

function publicCache(c: Context): void {
    c.header('Cache-Control', `public, max-age=${POLICY.publicCacheSeconds}`);
}

async function readJson(c: Context): Promise<Record<string, unknown> | null> {
    try {
        const parsed = await c.req.json();
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

/**
 * The booking API as a plain Hono app, so it runs unchanged on a Lambda Web
 * Function or a local Node server. CloudFront routes `/api/*` here.
 *
 * Public: `GET /api/clinics`, `GET /api/slots/:clinicId`, `POST /api/book`,
 * `GET /api/booking/:ref`. Signed by the paired desktop: everything under
 * `/api/clinic/`.
 */
export function createBookingApp(deps: BookingDeps): Hono {
    const app = new Hono();
    const log = deps.logger ?? stdoutLogger;
    const nowMs = deps.nowMs ?? Date.now;
    const timed = (entry: Omit<BookingLogEntry, 'ms'>, started: number) => log({ ...entry, ms: nowMs() - started });

    const isOnline = (clinic: Clinic, now: number) => clinic.online || now - clinic.lastSeenAt < POLICY.onlineWindowMs;
    const phoneKey = (clinicId: string, digest: string) =>
        crypto.createHmac('sha256', deps.phonePepper).update(`${clinicId}|${digest}`).digest('base64url');

    // CloudFront caches the public lists with a managed policy that keeps an
    // answer with no Cache-Control for a day, so every answer that did not
    // choose a cache lifetime (errors included) says no-store.
    app.use('*', async (c, next) => {
        await next();
        if (!c.res.headers.has('Cache-Control')) c.res.headers.set('Cache-Control', 'no-store');
    });

    // The hosted app's browsers sign their calls like any paired computer; this
    // only lets the page read the answers. These routes use no cookie.
    if (deps.webOrigins?.length) {
        app.use('/api/clinic/*', cors({
            origin: deps.webOrigins,
            allowMethods: ['GET', 'POST', 'PUT', 'DELETE'],
            allowHeaders: ['content-type', 'x-hip-id', 'x-nd-device', 'x-nd-timestamp', 'x-nd-nonce', 'x-nd-signature'],
            exposeHeaders: ['retry-after'],
            maxAge: 7200
        }));
    }

    app.get('/api/health', (c) => c.json({ ok: true }));

    // ---- Public ----

    /** Open, future slots for the next 14 days, soonest first. */
    const openSlots = async (clinicId: string) => {
        const now = nowMs();
        const today = istDate(now);
        const nowTime = new Date(now + 330 * 60 * 1000).toISOString().slice(11, 16);
        const slots = await deps.slots.listBetween(clinicId, today, addDays(today, POLICY.slotDays - 1));
        return slots
            .filter((slot) => slot.state === 'available' || (slot.state === 'held' && (slot.heldUntil ?? 0) <= now))
            .filter((slot) => slot.date > today || slot.time > nowTime)
            .map((slot) => ({ slotId: slot.slotId, date: slot.date, time: slot.time }))
            .sort((a, b) => a.slotId.localeCompare(b.slotId));
    };

    /** What a patient may know about a clinic. */
    const publicDetails = (clinic: Clinic) => ({
        clinicId: clinic.clinicId,
        slug: clinic.slug || clinic.clinicId,
        name: clinic.name,
        city: clinic.city,
        specialty: clinic.specialty,
        doctor: clinic.doctor || undefined,
        address: clinic.address || undefined,
        phone: clinic.phone || undefined,
        hours: clinic.hours,
        state: clinic.state || undefined,
        district: clinic.district || undefined,
        taluk: clinic.taluk || undefined
    });

    const directoryEntry = async (clinic: Clinic) => ({
        ...publicDetails(clinic),
        online: isOnline(clinic, nowMs()),
        sealingPublicKey: clinic.sealingPublicKey,
        next: (await openSlots(clinic.clinicId)).slice(0, POLICY.nextSlots)
    });

    app.get('/api/clinics', async (c) => {
        const started = nowMs();
        const clinics = await deps.clinics.listListed();
        const entries = await Promise.all(clinics.map(directoryEntry));
        publicCache(c);
        timed({ route: 'clinics', path: '/api/clinics', status: 200 }, started);
        // Search runs in the browser over this list: it is small, cached, and
        // keeps search terms out of CloudFront cache keys and logs.
        return c.json({ clinics: entries.sort((a, b) => a.name.localeCompare(b.name)) });
    });

    // One clinic by its slug (or its ID), for the clinic's own page.
    app.get('/api/clinics/:slug', async (c) => {
        const started = nowMs();
        const slug = c.req.param('slug');
        const owner = SLUG.test(slug) ? await deps.clinics.slugOwner(slug) : null;
        const clinicId = owner ?? (CLINIC_ID.test(slug) ? slug : null);
        const clinic = clinicId ? await deps.clinics.get(clinicId) : null;
        if (!clinic || !clinic.listed) {
            timed({ route: 'clinics', path: '/api/clinics/:slug', status: 404, code: 'unknown_clinic' }, started);
            return refuse(c, 404, 'unknown_clinic');
        }
        const entry = await directoryEntry(clinic);
        publicCache(c);
        timed({ route: 'clinics', path: '/api/clinics/:slug', clinicId: clinic.clinicId, status: 200 }, started);
        return c.json({ clinic: entry });
    });

    app.get('/api/slots/:clinicId', async (c) => {
        const started = nowMs();
        const clinicId = c.req.param('clinicId');
        const clinic = CLINIC_ID.test(clinicId) ? await deps.clinics.get(clinicId) : null;
        if (!clinic || !clinic.listed) {
            timed({ route: 'slots', path: '/api/slots/:clinicId', status: 404, code: 'unknown_clinic' }, started);
            return refuse(c, 404, 'unknown_clinic');
        }
        const open = await openSlots(clinicId);
        publicCache(c);
        timed({ route: 'slots', path: '/api/slots/:clinicId', clinicId, status: 200 }, started);
        return c.json({ clinicId, slots: open });
    });

    app.post('/api/book', bodyLimit({
        maxSize: LIMITS.bookBodyBytes,
        onError: (c) => refuse(c, 413, 'body_too_large')
    }), async (c) => {
        const started = nowMs();
        noStore(c);
        const body = await readJson(c);
        const clinicId = body?.clinicId;
        const ref = body?.ref;
        const slotId = body?.slotId ?? null;
        const digest = body?.phoneDigest;
        const sealed = body?.sealed;
        const sealedTo = body?.sealedTo;
        if (
            typeof clinicId !== 'string' || !CLINIC_ID.test(clinicId)
            || typeof ref !== 'string' || !BOOKING_REF.test(ref)
            || (slotId !== null && (typeof slotId !== 'string' || slotId.length > 16))
            || typeof digest !== 'string' || !PHONE_DIGEST.test(digest)
            || !isSealedEnvelope(sealed)
            || !isX25519PublicKey(sealedTo)
        ) {
            timed({ route: 'book', path: '/api/book', status: 400, code: 'bad_request' }, started);
            return refuse(c, 400, 'bad_request');
        }
        const clinic = await deps.clinics.get(clinicId);
        if (!clinic || !clinic.listed) {
            timed({ route: 'book', path: '/api/book', status: 404, code: 'unknown_clinic' }, started);
            return refuse(c, 404, 'unknown_clinic');
        }
        // Only the listing's computer can open the request. After a replacement
        // the old listing stays until the new computer lists the clinic again.
        const deviceId = clinic.deviceId;
        const current = () => (deviceId ? deps.activeDevices.isActive(deviceId, clinicId) : Promise.resolve(false));
        if (!(await current().catch(() => false))) {
            timed({ route: 'book', path: '/api/book', clinicId, status: 503, code: 'clinic_unavailable' }, started);
            return refuse(c, 503, 'clinic_unavailable');
        }
        // A form opened before the clinic's key changed reseals with this one.
        if (sealedTo !== clinic.sealingPublicKey) {
            timed({ route: 'book', path: '/api/book', clinicId, status: 409, code: 'clinic_key_changed' }, started);
            return refuse(c, 409, 'clinic_key_changed', { sealingPublicKey: clinic.sealingPublicKey });
        }

        const now = nowMs();
        const key = phoneKey(clinicId, digest);
        if (await deps.bookings.countOpen(clinicId, key, now) >= POLICY.maxOpenPerPhone) {
            timed({ route: 'book', path: '/api/book', clinicId, status: 429, code: 'too_many_open_requests' }, started);
            return refuse(c, 429, 'too_many_open_requests');
        }

        const expiresAt = now + POLICY.requestTtlMs;
        if (slotId !== null) {
            const slot = await deps.slots.get(clinicId, slotId);
            if (!slot) {
                timed({ route: 'book', path: '/api/book', clinicId, status: 404, code: 'unknown_slot' }, started);
                return refuse(c, 404, 'unknown_slot');
            }
            if (!(await deps.slots.hold(clinicId, slotId, ref, expiresAt, now))) {
                timed({ route: 'book', path: '/api/book', clinicId, status: 409, code: 'slot_taken' }, started);
                return refuse(c, 409, 'slot_taken');
            }
        }
        const undoHold = async () => {
            if (slotId !== null) await deps.slots.release(clinicId, slotId, ref).catch(() => false);
        };

        // Kept in a history only for a signed-in patient, or a number that has logged in.
        const login = deps.login;
        const accountId = login
            ? await (async () => (await sessionOf(c, login.store, deps.phonePepper, now))?.accountId
                ?? login.store.accountOf(identityKeyOf(deps.phonePepper, 'phone', digest)))().catch(() => null)
            : null;
        const booking: Booking = { ref, clinicId, slotId, status: 'requested', phoneKey: key, ...(accountId ? { accountId } : {}), createdAt: now, expiresAt };
        if (!(await deps.bookings.create(booking))) {
            await undoHold();
            timed({ route: 'book', path: '/api/book', clinicId, status: 409, code: 'ref_taken' }, started);
            return refuse(c, 409, 'ref_taken');
        }

        const rollBack = async (itemId: string | null, code: string) => {
            if (itemId) await deps.mailbox.remove(clinicId, [itemId]).catch(() => undefined);
            await deps.bookings.delete(ref).catch(() => undefined);
            await undoHold();
            timed({ route: 'book', path: '/api/book', clinicId, status: 503, code }, started);
            return refuse(c, 503, code);
        };
        let itemId: string | null = null;
        try {
            itemId = await deps.mailbox.put({ clinicId, type: 'booking-request', sealed });
            // A replacement purges mail stored before it. Checking after the put
            // means this item is either covered by that purge or still readable.
            if (!(await current())) return rollBack(itemId, 'clinic_unavailable');
        } catch {
            return rollBack(itemId, 'mailbox_unavailable');
        }
        // Best effort: the desktop also fetches on connect and every 30 minutes.
        deps.doorbell.ring(clinicId).catch(() => undefined);
        // The request is in; a history that cannot be written must not undo it.
        if (accountId) await login?.store.putVisit(accountId, accountVisit(booking, clinic)).catch(() => undefined);

        timed({ route: 'book', path: '/api/book', clinicId, status: 201 }, started);
        return c.json({ ref, status: STATUS_LABEL.requested }, 201);
    });

    app.get('/api/booking/:ref', async (c) => {
        const started = nowMs();
        noStore(c);
        const ref = c.req.param('ref').toUpperCase();
        const booking = BOOKING_REF.test(ref) ? await deps.bookings.get(ref) : null;
        if (!booking || booking.expiresAt <= nowMs()) {
            timed({ route: 'status', path: '/api/booking/:ref', status: 404, code: 'unknown_ref' }, started);
            return refuse(c, 404, 'unknown_ref');
        }
        const clinic = await deps.clinics.get(booking.clinicId);
        timed({ route: 'status', path: '/api/booking/:ref', clinicId: booking.clinicId, status: 200 }, started);
        return c.json({
            ref,
            status: STATUS_LABEL[booking.status],
            clinicName: clinic?.name ?? null,
            // With the key, so the page can seal a note that the visit is off.
            clinic: clinic ? { ...publicDetails(clinic), sealingPublicKey: clinic.sealingPublicKey } : null,
            slot: booking.visit ?? slotParts(booking.slotId),
            requestedAt: booking.createdAt,
            decidedAt: booking.decidedAt ?? null
        });
    });

    /** Copies a booking's new status and time to its history, if it has one. */
    const keep = async (booking: Pick<Booking, 'ref' | 'accountId' | 'status' | 'visit'>) => {
        if (!booking.accountId) return;
        await deps.login?.store.updateVisit(booking.accountId, booking.ref, { status: booking.status, ...booking.visit }).catch(() => undefined);
    };

    /**
     * Marks a visit off and frees its time. Safe to repeat: a repeat frees the
     * time again, in case an earlier attempt stopped half way. False when the
     * visit could not be called off.
     */
    const cancelBooking = async (ref: string) => {
        const before = await deps.bookings.get(ref);
        if (!before) return false;
        const now = nowMs();
        await deps.bookings.cancel(ref, { decidedAt: now, expiresAt: Math.min(before.expiresAt, now + POLICY.requestTtlMs) });
        // Read again: an acceptance may have given it a time just before.
        const booking = await deps.bookings.get(ref);
        if (booking?.status !== 'cancelled') return false;
        await keep(booking);
        const held = new Set([booking.slotId, booking.visit ? slotIdOf(booking.visit.date, booking.visit.time) : null]);
        for (const slotId of held) {
            if (slotId) await deps.slots.release(booking.clinicId, slotId, ref);
        }
        return true;
    };

    // The patient calls a visit off, giving the phone number it was booked
    // with: the reference alone travels in shared links. The clinic is told by
    // a sealed note in its mailbox, like the request itself, so no name or
    // number travels in the clear.
    app.post('/api/booking/:ref/cancel', bodyLimit({
        maxSize: LIMITS.bookBodyBytes,
        onError: (c) => refuse(c, 413, 'body_too_large')
    }), async (c) => {
        const started = nowMs();
        noStore(c);
        const path = '/api/booking/:ref/cancel';
        const ref = c.req.param('ref').toUpperCase();
        const body = await readJson(c);
        const sealed = body?.sealed;
        const sealedTo = body?.sealedTo;
        const digest = body?.phoneDigest;
        const fail = (status: number, code: string, extra: Record<string, unknown> = {}, clinicId?: string) => {
            timed({ route: 'status', path, clinicId, status, code }, started);
            return refuse(c, status, code, extra);
        };
        if (
            !BOOKING_REF.test(ref) || !isSealedEnvelope(sealed) || !isX25519PublicKey(sealedTo)
            || typeof digest !== 'string' || !PHONE_DIGEST.test(digest)
        ) return fail(400, 'bad_request');
        const booking = await deps.bookings.get(ref);
        if (!booking || booking.expiresAt <= nowMs()) return fail(404, 'unknown_ref');
        const { clinicId } = booking;
        const done = () => {
            timed({ route: 'status', path, clinicId, status: 200 }, started);
            return c.json({ ref, status: STATUS_LABEL.cancelled });
        };
        if (booking.status === 'cancelled') {
            await cancelBooking(ref);
            return done();
        }
        if (booking.status === 'declined') return fail(409, 'already_decided', { status: STATUS_LABEL.declined }, clinicId);
        const clinic = await deps.clinics.get(clinicId);
        if (!clinic) return fail(404, 'unknown_clinic', {}, clinicId);
        const active = clinic.deviceId ? await deps.activeDevices.isActive(clinic.deviceId, clinicId).catch(() => false) : false;
        if (!active) return fail(503, 'clinic_unavailable', {}, clinicId);
        if (sealedTo !== clinic.sealingPublicKey) return fail(409, 'clinic_key_changed', { sealingPublicKey: clinic.sealingPublicKey }, clinicId);
        // Counted before the number is compared, so guesses sent together cannot
        // get past the limit.
        if (!(await deps.bookings.takeCancelTry(ref, LIMITS.cancelTries))) return fail(429, 'too_many_tries', {}, clinicId);
        if (booking.phoneKey !== phoneKey(clinicId, digest)) return fail(403, 'wrong_phone', {}, clinicId);
        // The note first: a visit must not read as cancelled when the clinic
        // was never told.
        try {
            await deps.mailbox.put({ clinicId, type: 'booking-request', sealed });
        } catch {
            return fail(503, 'mailbox_unavailable', {}, clinicId);
        }
        const off = await cancelBooking(ref);
        deps.doorbell.ring(clinicId).catch(() => undefined);
        // The clinic declined it in the meantime.
        if (!off) return fail(409, 'already_decided', { status: STATUS_LABEL.declined }, clinicId);
        return done();
    });

    if (deps.login) {
        app.route('/', loginRoutes({
            ...deps.login, pepper: deps.phonePepper, limits: deps.limits, bookings: deps.bookings, clinics: deps.clinics, phoneKey, nowMs, log: timed
        }));
    }

    app.route('/', directoryRoutes({
        store: deps.directory,
        limits: deps.limits,
        pepper: deps.phonePepper,
        review: deps.review,
        nowMs,
        publicCacheSeconds: POLICY.publicCacheSeconds
    }));

    // ---- Signed by the clinic's paired desktop ----

    type ClinicEnv = { Variables: { clinicId: string; deviceId: string } };
    const clinicApi = new Hono<ClinicEnv>();

    clinicApi.use('*', bodyLimit({
        maxSize: LIMITS.clinicBodyBytes,
        onError: (c) => refuse(c, 413, 'body_too_large')
    }), async (c, next) => {
        const started = nowMs();
        noStore(c);
        const body = new Uint8Array(await c.req.arrayBuffer());
        const query = new URL(c.req.url).search.slice(1);
        const auth = await deps.devices.authenticate({ method: c.req.method, path: c.req.path, query, headers: c.req.raw.headers, body });
        if (!auth.ok) {
            timed({ route: 'clinic', path: '/api/clinic/*', status: auth.status, code: auth.code }, started);
            return refuse(c, auth.status, auth.code, auth.serverTimeMs ? { serverTime: auth.serverTimeMs } : {});
        }
        c.set('clinicId', auth.clinicId);
        c.set('deviceId', auth.deviceId);
        await deps.clinics.touch(auth.clinicId, nowMs());
        await next();
    });

    /**
     * The slug this listing should use: the one asked for, else the one the
     * clinic has, else one made from its name. Refused when the one asked for
     * is another clinic's or the clinic has claimed too many.
     */
    const chooseSlug = async (clinicId: string, name: string, wanted: string | undefined, existing: Clinic | null) => {
        const claimed = existing?.slugs ?? [];
        const keep = (slug: string) => ({ slug });
        const refused = (claim: 'taken' | 'limit') => (claim === 'taken' ? 'slug_taken' as const : 'slug_limit' as const);
        if (!wanted && existing?.slug) return keep(existing.slug);
        if (wanted && claimed.includes(wanted)) return keep(wanted);
        const claim = (slug: string) => deps.clinics.claimSlug(slug, clinicId, MAX_SLUGS);
        if (wanted) {
            const result = await claim(wanted);
            return result === 'claimed' ? keep(wanted) : refused(result);
        }
        const random = () => crypto.randomBytes(4).toString('hex').slice(0, 6);
        const base = slugify(name) ?? `clinic-${random()}`;
        const candidates = [base, ...[2, 3, 4, 5].map((n) => `${base}-${n}`), `${base.slice(0, 30)}-${random()}`];
        for (const slug of candidates) {
            if (RESERVED_SLUGS.has(slug)) continue;
            const result = await claim(slug);
            if (result === 'claimed') return keep(slug);
            if (result === 'limit') return refused(result);
        }
        return 'slug_taken' as const;
    };

    clinicApi.put('/listing', async (c) => {
        const started = nowMs();
        const clinicId = c.get('clinicId');
        const body = await readJson(c);
        const name = cleanText(body?.name);
        const city = cleanText(body?.city);
        const specialty = cleanText(body?.specialty) ?? 'General Practice';
        const sealingPublicKey = body?.sealingPublicKey;
        const doctor = optionalText(body?.doctor, LIMITS.textField);
        const address = optionalText(body?.address, LIMITS.addressField);
        const phone = optionalPhone(body?.phone);
        const hours = optionalHours(body?.hours);
        // Sent by newer desktops. A zero state clears the area.
        const given = body?.state;
        const area: { state?: number; district?: number; taluk?: number } | null = given === undefined ? {} : given === 0 ? { state: 0, district: 0, taluk: 0 }
            : cleanArea(given, body?.district, body?.taluk);
        const wanted = body?.slug === undefined || body?.slug === null || body?.slug === '' ? undefined : body.slug;
        if (
            !name || !city || !isX25519PublicKey(sealingPublicKey)
            || doctor === null || address === null || phone === null || hours === null || area === null
            || (wanted !== undefined && (typeof wanted !== 'string' || !SLUG.test(wanted) || RESERVED_SLUGS.has(wanted)))
        ) {
            timed({ route: 'clinic', path: '/api/clinic/listing', clinicId, status: 400, code: 'bad_request' }, started);
            return refuse(c, 400, 'bad_request');
        }
        const chosen = await chooseSlug(clinicId, name, wanted, await deps.clinics.get(clinicId));
        if (typeof chosen === 'string') {
            timed({ route: 'clinic', path: '/api/clinic/listing', clinicId, status: 409, code: chosen }, started);
            return refuse(c, 409, chosen);
        }
        await deps.clinics.upsertListing(clinicId, {
            name, city, specialty, sealingPublicKey, deviceId: c.get('deviceId'), doctor, address, phone, hours, ...chosen,
            // A new district with no taluk must not keep the old district's.
            ...(area.state === undefined ? {} : { ...area, taluk: area.taluk ?? 0 })
        }, nowMs());
        timed({ route: 'clinic', path: '/api/clinic/listing', clinicId, status: 200 }, started);
        return c.json({ clinicId, listed: true, slug: chosen.slug });
    });

    clinicApi.delete('/listing', async (c) => {
        const started = nowMs();
        const clinicId = c.get('clinicId');
        await deps.clinics.unlist(clinicId, nowMs());
        timed({ route: 'clinic', path: '/api/clinic/listing', clinicId, status: 200 }, started);
        return c.json({ clinicId, listed: false });
    });

    clinicApi.put('/slots', async (c) => {
        const started = nowMs();
        const clinicId = c.get('clinicId');
        const body = await readJson(c);
        const dates = body?.dates;
        const slots = body?.slots;
        const today = istDate(nowMs());
        const lastDay = addDays(today, POLICY.slotDays - 1);
        const datesOk = Array.isArray(dates) && dates.length > 0 && dates.length <= LIMITS.publishDays
            && dates.every((d) => isCalendarDate(d) && d >= today && d <= lastDay);
        const slotsOk = datesOk && Array.isArray(slots) && slots.length <= LIMITS.publishDays * LIMITS.slotsPerDay
            && slots.every((s) => s && typeof s === 'object' && dates.includes(s.date) && typeof s.time === 'string' && TIME.test(s.time));
        if (!datesOk || !slotsOk) {
            timed({ route: 'clinic', path: '/api/clinic/slots', clinicId, status: 400, code: 'bad_request' }, started);
            return refuse(c, 400, 'bad_request');
        }
        const unique = new Map<string, { date: string; time: string }>();
        for (const s of slots as { date: string; time: string }[]) unique.set(slotIdOf(s.date, s.time), { date: s.date, time: s.time });
        await deps.slots.publish(clinicId, dates as string[], [...unique.values()], nowMs());
        timed({ route: 'clinic', path: '/api/clinic/slots', clinicId, status: 200 }, started);
        return c.json({ clinicId, dates, published: unique.size });
    });

    clinicApi.get('/slots', async (c) => {
        const started = nowMs();
        const clinicId = c.get('clinicId');
        const from = c.req.query('from') ?? istDate(nowMs());
        const to = c.req.query('to') ?? addDays(from, POLICY.slotDays - 1);
        if (!isCalendarDate(from) || !isCalendarDate(to) || to < from) {
            timed({ route: 'clinic', path: '/api/clinic/slots', clinicId, status: 400, code: 'bad_request' }, started);
            return refuse(c, 400, 'bad_request');
        }
        const now = nowMs();
        const slots = (await deps.slots.listBetween(clinicId, from, to)).map((slot) => ({
            slotId: slot.slotId,
            date: slot.date,
            time: slot.time,
            state: slot.state === 'held' && (slot.heldUntil ?? 0) <= now ? 'available' : slot.state,
            ref: slot.state === 'held' && (slot.heldUntil ?? 0) <= now ? undefined : slot.ref
        }));
        timed({ route: 'clinic', path: '/api/clinic/slots', clinicId, status: 200 }, started);
        return c.json({ clinicId, slots });
    });

    /**
     * Books `slotId` for `ref` if the clinic published it: 'booked' when it is
     * now (or already was) this request's, 'taken' when someone else has it,
     * 'none' when there is no such published slot.
     */
    const takeSlot = async (clinicId: string, slotId: string, ref: string, untilMs: number) => {
        const slot = await deps.slots.get(clinicId, slotId);
        if (!slot) return 'none' as const;
        if (slot.ref === ref && slot.state === 'booked') return 'booked' as const;
        if (!(slot.ref === ref && slot.state === 'held') && !(await deps.slots.hold(clinicId, slotId, ref, untilMs, nowMs()))) return 'taken' as const;
        return (await deps.slots.book(clinicId, slotId, ref)) ? ('booked' as const) : ('taken' as const);
    };

    clinicApi.post('/bookings/:ref/decision', async (c) => {
        const started = nowMs();
        const clinicId = c.get('clinicId');
        const ref = c.req.param('ref');
        const body = await readJson(c);
        const decision = body?.decision;
        // The time the clinic is giving: for a call-back, or instead of the one asked for.
        const given = body?.visit as { date?: unknown; time?: unknown } | undefined;
        const givenOk = given === undefined || given === null
            || (isCalendarDate(given.date) && typeof given.time === 'string' && TIME.test(given.time));
        const replaces = typeof body?.replaces === 'string' && BOOKING_REF.test(body.replaces) ? body.replaces : null;
        const path = '/api/clinic/bookings/:ref/decision';
        const fail = (status: number, code: string, extra: Record<string, unknown> = {}) => {
            timed({ route: 'clinic', path, clinicId, status, code }, started);
            return refuse(c, status, code, extra);
        };
        if (!BOOKING_REF.test(ref) || (decision !== 'accepted' && decision !== 'declined') || !givenOk) return fail(400, 'bad_request');
        const booking = await deps.bookings.get(ref);
        if (!booking || booking.clinicId !== clinicId || booking.expiresAt <= nowMs()) return fail(404, 'unknown_ref');
        // A new time for a visit: the old one is let go once this one is confirmed.
        const moved = async () => {
            if (decision !== 'accepted' || !replaces || replaces === ref) return;
            const old = await deps.bookings.get(replaces);
            if (old?.clinicId === clinicId) await cancelBooking(replaces);
        };
        if (booking.status !== 'requested') {
            // A retried decision is fine; changing one is not.
            if (booking.status === decision) {
                await moved();
                return c.json({ ref, status: STATUS_LABEL[booking.status] });
            }
            return fail(409, 'already_decided', { status: STATUS_LABEL[booking.status] });
        }

        let visit: { date: string; time: string } | undefined;
        let expiresAt = booking.expiresAt;
        if (decision === 'accepted') {
            visit = given ? { date: given.date as string, time: given.time as string } : slotParts(booking.slotId) ?? undefined;
            if (visit) expiresAt = Math.min(Math.max(booking.expiresAt, visitExpiry(visit.date)), nowMs() + POLICY.maxVisitKeepMs);
            const target = visit ? slotIdOf(visit.date, visit.time) : null;
            if (target) {
                const taken = await takeSlot(clinicId, target, ref, expiresAt);
                // The requested slot must still be the patient's; any other time
                // the clinic chooses need not have been published.
                if (target === booking.slotId && taken !== 'booked') return fail(409, 'slot_lost');
                if (taken === 'taken') return fail(409, 'slot_taken');
            }
            if (booking.slotId !== null && target !== booking.slotId) await deps.slots.release(clinicId, booking.slotId, ref);
        } else if (booking.slotId !== null) {
            await deps.slots.release(clinicId, booking.slotId, ref);
        }

        if (!(await deps.bookings.decide(ref, decision, { decidedAt: nowMs(), expiresAt, visit }))) {
            const latest = await deps.bookings.get(ref);
            if (latest?.status === decision) {
                await moved();
                return c.json({ ref, status: STATUS_LABEL[decision] });
            }
            // Cancelled while this was being accepted: give the time back.
            if (latest?.status === 'cancelled' && visit) await deps.slots.release(clinicId, slotIdOf(visit.date, visit.time), ref);
            return fail(409, 'already_decided', latest ? { status: STATUS_LABEL[latest.status] } : {});
        }
        await keep({ ref, accountId: booking.accountId, status: decision, visit });
        await moved();
        timed({ route: 'clinic', path, clinicId, status: 200 }, started);
        return c.json({ ref, status: STATUS_LABEL[decision] });
    });

    app.route('/api/clinic', clinicApi);

    app.notFound((c) => refuse(c, 404, 'not_found'));
    app.onError((_error, c) => refuse(c, 500, 'internal_error'));
    return app;
}
