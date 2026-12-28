/**
 * NalamDesk Cloud's relay and booking service, made up, on this computer: just
 * what pairing and online booking ask of them. It checks no signature. For
 * specs only.
 */
import * as crypto from 'node:crypto';
import * as http from 'node:http';

export const FAKE_CODE = 'ABCD-2345';
const CLINIC_ID = 'clinic-made-up';
const WAKE_KEY = crypto.createECDH('prime256v1').generateKeys('base64url');

export interface FakeBooking {
    ref: string;
    name: string;
    phone: string;
    date: string;
    time: string;
    reason?: string;
}

/** Seals as a patient's browser does (cloud/booking/web/src/lib/seal.ts). */
function seal(plain: unknown, recipient: string, type: string): string {
    const peer = crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b656e032100', 'hex'), Buffer.from(recipient, 'base64')]), format: 'der', type: 'spki' });
    const once = crypto.generateKeyPairSync('x25519');
    const salt = crypto.randomBytes(16);
    const key = Buffer.from(crypto.hkdfSync('sha256', crypto.diffieHellman({ publicKey: peer, privateKey: once.privateKey }), salt, Buffer.from('nalamdesk-mailbox-v1'), 32));
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(`nalamdesk-mailbox-v1|${CLINIC_ID}|${type}`));
    const ct = Buffer.concat([cipher.update(JSON.stringify(plain)), cipher.final()]);
    return Buffer.from(JSON.stringify({
        v: 1, epk: once.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64'),
        salt: salt.toString('base64'), iv: iv.toString('base64'), ct: ct.toString('base64'), tag: cipher.getAuthTag().toString('base64')
    })).toString('base64');
}

/** `port` 0 takes any that is free. */
export async function fakeCloud(port = 0) {
    let sealingKey = '';
    let inbox: Array<{ id: string; type: string; sealed: string }> = [];
    let slots: Array<{ slotId: string; date: string; time: string; state: string }> = [];
    let items = 0;
    let unreachable = false;
    const phones = new Set<string>();
    const decisions = new Map<string, string>();
    const acknowledged: string[] = [];
    const shareAnswers: any[] = [];
    const gatewayCalls: Array<{ path: string; body: any; headers: http.IncomingHttpHeaders }> = [];
    const newKeys: string[] = [];
    const delivered: Array<{ url: string; payload: string }> = [];
    let refusals = 0;
    let refused = '';

    const route = (method: string, path: string, body: any, headers: http.IncomingHttpHeaders): [number, unknown] => {
        if (path.startsWith('/abdm/gateway/')) {
            if (refusals > 0 && path.endsWith(refused)) { refusals--; return [503, { error: 'unavailable' }]; }
            gatewayCalls.push({ path: path.slice('/abdm/gateway'.length), body, headers });
            if (path.endsWith('/patient-share/v3/on-share')) shareAnswers.push(body);
            return [202, {}];
        }
        if (path === '/pairing/request' && method === 'POST') sealingKey = body.sealingPublicKey;
        if (path === '/pairing/request' && method === 'POST') return [202, { requestId: 'request-1', expiresAt: Date.now() + 3_600_000 }];
        if (path === '/pairing/request' && method === 'DELETE') return [204, null];
        if (path === '/pairing/activate') {
            return body.code === FAKE_CODE.replace('-', '')
                ? [200, { deviceId: 'cloud-device-1', clinicId: CLINIC_ID, hipId: body.hfrId, dataPushUrl: 'https://relay.example.in/push/made-up' }]
                : [403, { error: 'bad_code', attemptsLeft: 4 }];
        }
        if (path === '/device/rotate-key') {
            newKeys.push(body.signingPublicKey);
            return [204, null];
        }
        if (path === '/device/wake' && method === 'GET') return [200, { key: WAKE_KEY }];
        if (path === '/device/wake' || path === '/device/wake/stop') {
            if (path === '/device/wake') phones.add(body.endpoint);
            else phones.delete(body.endpoint);
            return [204, null];
        }
        if (path === '/hip/deliver') {
            delivered.push(body);
            return [200, { ok: true }];
        }
        if (path === '/inbox') return [200, { items: inbox, more: false }];
        if (path === '/inbox/ack') {
            acknowledged.push(...body.ids);
            inbox = inbox.filter((item) => !body.ids.includes(item.id));
            return [200, {}];
        }
        if (path === '/api/clinic/listing') {
            if (method === 'PUT') sealingKey = body.sealingPublicKey;
            return [200, method === 'PUT' ? { slug: body.slug || 'made-up-clinic' } : {}];
        }
        if (path === '/api/clinic/slots') {
            if (method === 'PUT') {
                slots = body.slots.map((slot: { date: string; time: string }) => ({ ...slot, slotId: `${slot.date}T${slot.time}`, state: 'open' }));
                return [200, { published: slots.length }];
            }
            return [200, { slots }];
        }
        const decided = /^\/api\/clinic\/bookings\/(\w+)\/decision$/.exec(path);
        if (decided) {
            const before = decisions.get(decided[1]);
            if (before) return [409, { error: 'already_decided', status: before }];
            decisions.set(decided[1], body.decision.toUpperCase());
            return [200, {}];
        }
        return [404, { error: 'not_found' }];
    };

    const server = http.createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on('data', (chunk) => chunks.push(chunk));
        request.on('end', () => {
            if (unreachable) return void request.socket.destroy();
            // As the real services do for the hosted app's pages.
            if (request.headers.origin) {
                response.setHeader('access-control-allow-origin', request.headers.origin);
                response.setHeader('access-control-allow-methods', 'GET, POST, PUT, DELETE');
                response.setHeader('access-control-allow-headers', String(request.headers['access-control-request-headers'] ?? ''));
            }
            if (request.method === 'OPTIONS') return void response.writeHead(204).end();
            const text = Buffer.concat(chunks).toString();
            const [status, answer] = route(request.method!, request.url!.split('?')[0], text ? JSON.parse(text) : {}, request.headers);
            response.writeHead(status, { 'content-type': 'application/json' });
            response.end(status === 204 ? undefined : JSON.stringify(answer));
        });
    });
    await new Promise<void>((done) => server.listen(port, '127.0.0.1', done));
    const push = (type: string, plain: unknown) => {
        const id = `item${++items}`;
        inbox.push({ id, type, sealed: seal(plain, sealingKey, type) });
        return id;
    };

    return {
        url: `http://localhost:${(server.address() as { port: number }).port}`,
        decisions,
        acknowledged,
        /** While down, every request fails as if the network were gone. */
        down: (value: boolean) => { unreachable = value; },
        /** What the clinic told the gateway about each shared profile. */
        shareAnswers,
        /** The gateway refuses the next `times` calls to a path ending in `ending`. */
        refuse: (times: number, ending: string) => { refusals = times; refused = ending; },
        /** Where the browsers are that asked to be woken. Nothing wakes them: a spec does. */
        phones,
        /** Signing keys that replaced an earlier one. */
        newKeys,
        /** Encrypted records passed on to a requester. */
        delivered,
        /** Every call the clinic made to the gateway, in order. */
        gatewayCalls,
        /** A patient shares their profile at the counter. The clinic must be listed, as for a booking. */
        share: (patient: Record<string, unknown>, requestId: string) => push('abdm-callback', {
            path: '/api/v3/hip/patient/share', headers: { 'request-id': requestId },
            body: JSON.stringify({ metaData: { context: 'counter-1' }, profile: { patient } })
        }),
        /** Items not yet acknowledged. */
        waiting: () => inbox.map((item) => item.id),
        /** A patient books online. The clinic must be listed, which gave the key to seal to. */
        book: ({ ref, name, phone, date, time, reason = '' }: FakeBooking) =>
            push('booking-request', { v: 1, ref, clinicId: CLINIC_ID, slotId: `${date}T${time}`, slot: { date, time }, name, phone, reason }),
        /** A hospital's push of records, as the relay holds it. */
        push: (body: Record<string, unknown>) => push('abdm-data-push', body),
        /** An ABDM callback, as the relay holds it. */
        callback: (path: string, body: unknown, requestId: string) =>
            push('abdm-callback', { path, headers: { 'request-id': requestId }, body: JSON.stringify(body) }),
        close: () => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); })
    };
}
