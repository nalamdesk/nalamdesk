import { describe, expect, it } from 'vitest';
import type { ReviewDeps } from '../src/directory.js';
import type { Listing } from '../src/ports.js';
import { harness } from './helpers.js';

// Coimbatore district and its Sulur taluk, in Tamil Nadu.
const AREA = { state: 33, district: 569, taluk: 5896 };

const review: ReviewDeps = {
    verify: async (authorization) => (authorization === 'Bearer good' ? { sub: 's', username: 'sankara' } : null),
    clientId: 'client',
    authDomain: 'auth.example',
    exchange: async (body) => (body.get('code') === 'ok'
        ? new Response(JSON.stringify({ access_token: 'good', expires_in: 3600 }), { headers: { 'content-type': 'application/json' } })
        : new Response('', { status: 400 }))
};

const submission = (over: Record<string, unknown> = {}) => ({
    name: 'Annai Clinic', specialty: 'General practice', address: '6, Trichy Road', phone: '0422 555 0190', pin: '641402',
    state: 33, district: 569, senderPhone: '98765 43210', worksThere: true, ...over
});

async function setup() {
    const h = await harness({ review });
    const staff = (method: string, path: string, body?: unknown, token = 'good') => h.app.request(path, {
        method, headers: { 'content-type': 'application/json', 'x-ops-token': token }, body: body === undefined ? undefined : JSON.stringify(body)
    });
    const queue = async () => ((await (await staff('GET', '/api/review/queue')).json()) as { entries: { item: Listing; alike?: unknown[] }[] }).entries;
    const area = async (code: string) => ((await (await h.app.request(`/api/directory/${code}`)).json()) as { listings: Record<string, unknown>[] }).listings;
    /** Sends a clinic in and publishes it. */
    const publish = async (over: Record<string, unknown> = {}) => {
        await h.post('/api/listings', submission(over));
        const { item } = (await queue()).at(-1)!;
        await staff('PUT', `/api/review/listings/${item.id}`, { ...submission(over) });
        return item.id;
    };
    return { ...h, staff, queue, area, publish };
}

describe('clinic directory', () => {
    it('keeps a submission hidden until it is published, then drops the sender', async () => {
        const h = await setup();
        expect((await h.post('/api/listings', submission())).status).toBe(201);
        expect(await h.area('all')).toEqual([]);
        const [entry] = await h.queue();
        expect(entry!.item).toMatchObject({ name: 'Annai Clinic', status: 'new', sender: { phone: '9876543210', worksThere: true } });
        expect((await h.app.request(`/api/listings/${entry!.item.id}`)).status).toBe(404);

        expect((await h.staff('PUT', `/api/review/listings/${entry!.item.id}`, submission({ address: '7, Trichy Road' }))).status).toBe(200);
        expect(await h.queue()).toEqual([]);
        const [shown] = await h.area('d569');
        expect(shown).toMatchObject({ address: '7, Trichy Road', phone: '0422 555 0190', state: 33, district: 569 });
        expect(shown).not.toHaveProperty('sender');
        expect(JSON.stringify([...h.directory.rows.values()])).not.toContain('9876543210');
    });

    it('filters by state and district', async () => {
        const h = await setup();
        await h.publish({ ...AREA });
        expect(await h.area('s33')).toHaveLength(1);
        expect(await h.area('s32')).toEqual([]);
        expect(await h.area('d568')).toEqual([]);
        expect((await h.app.request('/api/directory/d99999')).status).toBe(404);
    });

    it('refuses an incomplete clinic or an area that does not belong together', async () => {
        const h = await setup();
        for (const bad of [{ name: '' }, { phone: 'call us' }, { state: 32 }, { district: 'x' }, { taluk: 1 }, { pin: '12' }, { senderPhone: '12345' }, { worksThere: 'yes' }]) {
            expect((await h.post('/api/listings', submission(bad))).status, JSON.stringify(bad)).toBe(400);
        }
        expect(await h.queue()).toEqual([]);
    });

    it('limits how many one address may send in a day', async () => {
        const h = await setup();
        const send = (address: string) => h.app.request('/api/listings', {
            method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': address }, body: JSON.stringify(submission())
        });
        for (let i = 0; i < 10; i++) expect((await send('1.2.3.4')).status).toBe(201);
        // The first address in the list is whatever the caller wrote.
        expect((await send('9.9.9.9, 1.2.3.4')).status).toBe(429);
        expect((await send('1.2.3.5')).status).toBe(201);
    });

    it('takes claims and reports about published clinics, and the reviewer closes them', async () => {
        const h = await setup();
        const id = await h.publish();
        expect((await h.post(`/api/listings/${id}/claim`, { name: 'Dr. Devi', role: 'Doctor', phone: '9876500000' })).status).toBe(201);
        expect((await h.post(`/api/listings/${id}/report`, { reason: 'phone', note: '0422 555 0143' })).status).toBe(201);
        expect((await h.post(`/api/listings/${id}/report`, { reason: 'other' })).status).toBe(400);
        expect((await h.post('/api/listings/cAAAAAAAAAAAAAAAA/report', { reason: 'closed' })).status).toBe(404);

        const entries = await h.queue() as unknown as { item: { id: string; kind: string }; listing: { id: string } }[];
        expect(entries.map((e) => e.item.kind).sort()).toEqual(['claim', 'report']);
        expect(entries[0]!.listing.id).toBe(id);
        for (const { item } of entries) {
            expect((await h.staff('POST', `/api/review/entries/${item.id}/close`, { confirmed: true })).status).toBe(200);
        }
        expect(await h.queue()).toEqual([]);
        expect((await h.area('all'))[0]).toMatchObject({ claimed: true });
        expect((await h.staff('DELETE', `/api/review/listings/${id}`)).status).toBe(200);
        expect(await h.area('all')).toEqual([]);
    });

    it('flags a submission that looks already listed', async () => {
        const h = await setup();
        await h.publish();
        await h.post('/api/listings', submission({ name: 'Annai Hospital', phone: '0422 555 0999' }));
        expect((await h.queue())[0]!.alike).toHaveLength(1);
    });

    it('lets only a signed-in reviewer in, and trades a sign-in code for the token', async () => {
        const h = await setup();
        expect((await h.staff('GET', '/api/review/queue', undefined, 'bad')).status).toBe(401);
        expect((await h.app.request('/api/review/queue')).status).toBe(401);
        expect(await (await h.app.request('/api/review/config')).json()).toEqual({ clientId: 'client', authDomain: 'auth.example' });
        const trade = (code: string) => h.post('/api/review/token', { code, verifier: 'v', redirectUri: 'https://x/review' });
        expect(await (await trade('ok')).json()).toEqual({ token: 'good', expiresIn: 3600 });
        expect((await trade('no')).status).toBe(401);
    });

    it('has no review routes where there is no sign-in', async () => {
        const h = await harness();
        expect((await h.app.request('/api/review/queue')).status).toBe(404);
    });

    it('takes the area a clinic chooses in its booking settings', async () => {
        const h = await setup();
        const listing = { name: 'Arogya Clinic', city: 'Coimbatore', sealingPublicKey: h.clinic.publicRaw };
        const shown = async () => ((await (await h.app.request('/api/clinics')).json()) as { clinics: Record<string, unknown>[] }).clinics[0];
        expect((await h.clinicCall('PUT', '/api/clinic/listing', { ...listing, ...AREA })).status).toBe(200);
        expect(await shown()).toMatchObject(AREA);
        // An older desktop sends no area: it stays.
        await h.clinicCall('PUT', '/api/clinic/listing', listing);
        expect(await shown()).toMatchObject(AREA);
        await h.clinicCall('PUT', '/api/clinic/listing', { ...listing, state: 33, district: 568 });
        expect(await shown()).not.toHaveProperty('taluk');
        expect((await h.clinicCall('PUT', '/api/clinic/listing', { ...listing, state: 32, district: 568 })).status).toBe(400);
        await h.clinicCall('PUT', '/api/clinic/listing', { ...listing, state: 0 });
        expect(await shown()).not.toHaveProperty('district');
    });
});
