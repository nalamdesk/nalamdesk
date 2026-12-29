import * as crypto from 'node:crypto';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { OpsTokenVerifier } from '@nalamdesk/cloud-shared/ops-auth';
import { areaPrefix, cleanArea } from './places.js';
import { CLAIM_ROLES, REPORT_REASONS, type Claim, type DirectoryStore, type Listing, type Report } from './ports.js';
import { cleanText, LIMITS, optionalPhone } from './validate.js';

export const DIRECTORY_POLICY = {
    /** Listings, claims and reports one address may send in a day, and everyone together. */
    perAddressPerDay: 10,
    perDay: 300,
    /** Listings one area request returns. */
    pageSize: 1000,
    queueSize: 200
};

export interface ReviewDeps {
    verify: OpsTokenVerifier;
    /** The Cognito app client and sign-in pages the review page uses. */
    clientId: string;
    authDomain: string;
    /** Trades a sign-in code for tokens, so the site's pages call only this API. */
    exchange(body: URLSearchParams): Promise<Response>;
}

export interface DirectoryDeps {
    store: DirectoryStore;
    /** Server secret; addresses are only ever counted as a keyed hash of themselves. */
    pepper: Uint8Array;
    review?: ReviewDeps;
    nowMs: () => number;
    publicCacheSeconds: number;
}

const ID = /^[ckr][A-Za-z0-9_-]{16}$/;
const PIN = /^[1-9]\d{5}$/;

const newId = (kind: 'c' | 'k' | 'r') => kind + crypto.randomBytes(12).toString('base64url');

/** An Indian mobile number as ten digits, or null. */
export function mobile(value: unknown): string | null {
    if (typeof value !== 'string' || value.length > 20) return null;
    const digits = value.replace(/[\s()-]/g, '').replace(/^(\+91|0)(?=\d{10}$)/, '');
    return /^[6-9]\d{9}$/.test(digits) ? digits : null;
}

/** The fields a listing shows, from a submission or the reviewer's edits; null if any is unusable. */
function listingFields(body: Record<string, unknown>) {
    const name = cleanText(body.name);
    const specialty = cleanText(body.specialty);
    const address = cleanText(body.address, LIMITS.addressField);
    const phone = optionalPhone(body.phone);
    const area = cleanArea(body.state, body.district, body.taluk);
    const pin = body.pin === undefined || body.pin === '' ? undefined : typeof body.pin === 'string' && PIN.test(body.pin) ? body.pin : null;
    if (!name || !specialty || !address || !phone || !area || pin === null) return null;
    return { name, specialty, address, phone, pin, state: area.state, district: area.district, taluk: area.taluk };
}

/** What anyone may see of a published listing. */
const publicListing = (l: Listing) => ({
    id: l.id, name: l.name, specialty: l.specialty, address: l.address, phone: l.phone, pin: l.pin,
    state: l.state, district: l.district, taluk: l.taluk, claimed: l.claimed || undefined, checkedAt: l.publishedAt
});

async function readJson(c: Context): Promise<Record<string, unknown> | null> {
    try {
        const parsed = await c.req.json();
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

const refuse = (c: Context, status: number, code: string) => c.json({ error: code }, status as 400);

const small = bodyLimit({ maxSize: LIMITS.bookBodyBytes, onError: (c) => refuse(c, 413, 'body_too_large') });

/**
 * `/api/directory/:area` and `/api/listings*` for the public, and
 * `/api/review/*` for the person who checks what comes in (an ops sign-in).
 * The token travels in `x-ops-token`: CloudFront signs requests to the API in
 * the Authorization header.
 */
export function directoryRoutes(deps: DirectoryDeps): Hono {
    const app = new Hono();
    const { store, nowMs } = deps;

    const listing = async (id: string) => {
        const item = ID.test(id) ? await store.get(id) : null;
        return item?.kind === 'listing' ? item : null;
    };
    const published = async (id: string) => {
        const item = await listing(id);
        return item?.status === 'published' ? item : null;
    };

    /** Counts this write against the sender's address and the day's total. */
    const allowed = async (c: Context) => {
        const now = nowMs();
        const day = new Date(now).toISOString().slice(0, 10);
        // CloudFront appends the address it saw; anything before it is the caller's own claim.
        const address = c.req.header('x-forwarded-for')?.split(',').pop()?.trim() || 'unknown';
        const key = crypto.createHmac('sha256', deps.pepper).update(`${day}|${address}`).digest('base64url');
        const until = now + 2 * 24 * 60 * 60 * 1000;
        return (await store.count(`limit#${day}#${key}`, DIRECTORY_POLICY.perAddressPerDay, until))
            && store.count(`limit#${day}`, DIRECTORY_POLICY.perDay, until);
    };

    app.get('/api/directory/:area', async (c) => {
        const prefix = areaPrefix(c.req.param('area'));
        if (prefix === null) return refuse(c, 404, 'unknown_area');
        const found = await store.published(prefix, DIRECTORY_POLICY.pageSize + 1);
        c.header('Cache-Control', `public, max-age=${deps.publicCacheSeconds}`);
        return c.json({ listings: found.slice(0, DIRECTORY_POLICY.pageSize).map(publicListing), more: found.length > DIRECTORY_POLICY.pageSize });
    });

    app.get('/api/listings/:id', async (c) => {
        const found = await published(c.req.param('id'));
        return found ? c.json({ listing: publicListing(found) }) : refuse(c, 404, 'unknown_listing');
    });

    app.post('/api/listings', small, async (c) => {
        const body = await readJson(c);
        const fields = body && listingFields(body);
        const sender = mobile(body?.senderPhone);
        if (!fields || !sender || typeof body?.worksThere !== 'boolean') return refuse(c, 400, 'bad_request');
        if (!(await allowed(c))) return refuse(c, 429, 'too_many_today');
        await store.put({
            id: newId('c'), kind: 'listing', status: 'new', ...fields,
            sender: { phone: sender, worksThere: body.worksThere }, sentAt: nowMs()
        });
        return c.json({ ok: true }, 201);
    });

    app.post('/api/listings/:id/claim', small, async (c) => {
        const body = await readJson(c);
        const name = cleanText(body?.name);
        const role = CLAIM_ROLES.find((r) => r === body?.role);
        const phone = mobile(body?.phone);
        if (!name || !role || !phone) return refuse(c, 400, 'bad_request');
        const found = await published(c.req.param('id'));
        if (!found) return refuse(c, 404, 'unknown_listing');
        if (!(await allowed(c))) return refuse(c, 429, 'too_many_today');
        await store.put({ id: newId('k'), kind: 'claim', listingId: found.id, name, role, phone, sentAt: nowMs() });
        return c.json({ ok: true }, 201);
    });

    app.post('/api/listings/:id/report', small, async (c) => {
        const body = await readJson(c);
        const reason = REPORT_REASONS.find((r) => r === body?.reason);
        const note = body?.note === undefined || body.note === '' ? undefined : cleanText(body.note, LIMITS.addressField);
        if (!reason || note === null) return refuse(c, 400, 'bad_request');
        const found = await published(c.req.param('id'));
        if (!found) return refuse(c, 404, 'unknown_listing');
        if (!(await allowed(c))) return refuse(c, 429, 'too_many_today');
        await store.put({ id: newId('r'), kind: 'report', listingId: found.id, reason, note, sentAt: nowMs() });
        return c.json({ ok: true }, 201);
    });

    // ---- Review ----

    const review = deps.review;
    if (!review) return app;

    app.get('/api/review/config', (c) => c.json({ clientId: review.clientId, authDomain: review.authDomain }));

    app.post('/api/review/token', small, async (c) => {
        const body = await readJson(c);
        const { code, verifier, redirectUri } = body ?? {};
        if (typeof code !== 'string' || typeof verifier !== 'string' || typeof redirectUri !== 'string') return refuse(c, 400, 'bad_request');
        const answer = await review.exchange(new URLSearchParams({
            grant_type: 'authorization_code', client_id: review.clientId, code, redirect_uri: redirectUri, code_verifier: verifier
        }));
        if (!answer.ok) return refuse(c, 401, 'unauthorized');
        const tokens = (await answer.json()) as { access_token?: string; expires_in?: number };
        return c.json({ token: tokens.access_token, expiresIn: tokens.expires_in });
    });

    const signedIn = new Hono();
    signedIn.use('*', async (c, next) => {
        const token = c.req.header('x-ops-token');
        if (!(await review.verify(token ? `Bearer ${token}` : undefined))) return refuse(c, 401, 'unauthorized');
        await next();
    });

    signedIn.get('/queue', async (c) => {
        const items = await store.queue(DIRECTORY_POLICY.queueSize);
        const entries = await Promise.all(items.map(async (item) => {
            if (item.kind !== 'listing') return { item, listing: await published(item.listingId) };
            // Published listings in the same district with the same number or a like name.
            const nearby = await store.published(areaPrefix(`d${item.district}`) ?? '', DIRECTORY_POLICY.pageSize);
            const first = item.name.toLowerCase().split(' ')[0] as string;
            const alike = nearby.filter((other) => other.phone.replace(/\D/g, '') === item.phone.replace(/\D/g, '')
                || (first.length > 3 && other.name.toLowerCase().startsWith(first)));
            return { item, alike: alike.slice(0, 3).map(publicListing) };
        }));
        return c.json({ entries });
    });

    signedIn.get('/listings/:area', async (c) => {
        const prefix = areaPrefix(c.req.param('area'));
        if (prefix === null) return refuse(c, 404, 'unknown_area');
        return c.json({ listings: (await store.published(prefix, DIRECTORY_POLICY.pageSize)).map(publicListing) });
    });

    // Publish a new listing, or save edits to a published one. Either way the
    // sender's number goes: nothing needs it after the check.
    signedIn.put('/listings/:id', small, async (c) => {
        const current = await listing(c.req.param('id'));
        if (!current) return refuse(c, 404, 'unknown_listing');
        const body = await readJson(c);
        const fields = body && listingFields(body);
        if (!fields) return refuse(c, 400, 'bad_request');
        await store.put({
            id: current.id, kind: 'listing', status: 'published', ...fields, claimed: current.claimed,
            sentAt: current.sentAt, publishedAt: nowMs()
        });
        return c.json({ ok: true });
    });

    // Reject a new listing or take down a published one.
    signedIn.delete('/listings/:id', async (c) => {
        const current = await listing(c.req.param('id'));
        if (!current) return refuse(c, 404, 'unknown_listing');
        await store.delete(current.id);
        return c.json({ ok: true });
    });

    // Close a report or a claim. `confirmed` marks the listing as claimed.
    signedIn.post('/entries/:id/close', small, async (c) => {
        const id = c.req.param('id');
        const item = ID.test(id) ? await store.get(id) : null;
        if (!item || item.kind === 'listing') return refuse(c, 404, 'unknown_entry');
        const body = await readJson(c);
        if (item.kind === 'claim' && body?.confirmed === true) {
            const found = await published(item.listingId);
            if (found) await store.put({ ...found, claimed: true });
        }
        await store.delete(item.id);
        return c.json({ ok: true });
    });

    app.route('/api/review', signedIn);
    return app;
}
