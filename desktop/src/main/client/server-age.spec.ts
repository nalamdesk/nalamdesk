import { describe, expect, it, vi } from 'vitest';
import { isTooOld, sendUnlessPlanWouldBeLost, serverRelease, VISIT_PLAN_REFUSED } from './server-age';

const transportFor = (serverVersion: string) => {
    const request = vi.fn(async (req: any) => ({
        status: 200,
        headers: {},
        body: JSON.stringify(req.path === '/api/server/hello' ? { serverVersion } : { ok: true })
    }));
    return { request, stream: vi.fn() } as any;
};
const rpc = (method: string, input: unknown) =>
    ({ method: 'POST' as const, path: `/api/ipc/${method}`, headers: {}, body: JSON.stringify([input]) });
const sent = (transport: any) => transport.request.mock.calls.map(([req]: any) => req.path);

describe('the release a server runs', () => {
    it('is its x.y.z, and nothing when it cannot say', async () => {
        expect(await serverRelease(transportFor('0.0.16'))).toBe('0.0.16');
        for (const unreadable of ['unknown', '', '0.0.16/../x', 'v0.0.16']) {
            expect(await serverRelease(transportFor(unreadable)), unreadable).toBeNull();
        }
        const down = { request: vi.fn(async () => { throw new Error('ECONNREFUSED'); }) } as any;
        expect(await serverRelease(down)).toBeNull();
    });
});

describe('a joined computer newer than its server', () => {
    it('reads versions, and leaves an unreadable one alone', () => {
        expect(['0.0.14', 'v0.0.9'].map(isTooOld)).toEqual([true, true]);
        expect(['0.0.15', '0.0.100', '0.1.0', '1.0.0', 'unknown', undefined].map(isTooOld)).toEqual([false, false, false, false, false, false]);
    });

    it.each([
        ['completeConsultation', { encounterId: 1, visit: { follow_up_date: '2027-01-05' } }],
        ['saveConsultationProgress', { encounterId: 1, visit: { investigations: [{ code: 'cbc' }] } }],
        ['postponeConsultation', { encounterId: 1, visit: { follow_up_date: '2027-01-05' } }],
        ['saveVisit', { id: 4, follow_up_date: '2027-01-05' }]
    ])('does not send %s with a plan to an old server', async (method, input) => {
        const transport = transportFor('0.0.14');
        const res = await sendUnlessPlanWouldBeLost(transport, rpc(method, input));
        expect(res.status).toBe(409);
        expect(JSON.parse(res.body).error).toBe(VISIT_PLAN_REFUSED);
        expect(sent(transport)).toEqual(['/api/server/hello']);
    });

    it('sends a visit without a plan, and any visit to a current server', async () => {
        const old = transportFor('0.0.14');
        await sendUnlessPlanWouldBeLost(old, rpc('completeConsultation', { visit: { follow_up_date: '', investigations: [] } }));
        expect(sent(old)).toEqual(['/api/ipc/completeConsultation']);

        const current = transportFor('0.0.15');
        const res = await sendUnlessPlanWouldBeLost(current, rpc('completeConsultation', { visit: { follow_up_date: '2027-01-05' } }));
        expect(res.status).toBe(200);
    });
});
