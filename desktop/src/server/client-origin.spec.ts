import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import type { AddressInfo } from 'node:net';
import { DatabaseService } from '../main/services/DatabaseService';
import { TestDatabase } from '../main/testing/TestDatabase';
import { ApiServer } from './app';
import { clientOrigin, markRelayConnection } from './client-origin';
import { createDeviceKey, devicePublicKey, devicePublicKeyHash } from '../shared/device-key';
import { DEVICE_HEADER } from '../shared/protocol';

delete process.env['JWT_SECRET'];

const PASSWORD = 'correct horse battery staple';

describe('client origin', () => {
    const request = (socket: object, ip: string) => ({ ip, raw: { socket } }) as any;

    it('counts only unmarked loopback connections as local', () => {
        expect(clientOrigin(request({}, '127.0.0.1')).local).toBe(true);
        expect(clientOrigin(request({}, '::1')).local).toBe(true);
        expect(clientOrigin(request({}, '192.168.1.20')).local).toBe(false);
        const socket = {};
        markRelayConnection(socket, '127.0.0.1');
        expect(clientOrigin(request(socket, '127.0.0.1')))
            .toEqual({ address: 'relay:127.0.0.1', limitKey: 'relay:127.0.0.1', viaRelay: true, local: false, clientKey: null });
    });

    it('keeps only address characters from what the relay reports', () => {
        const socket = {};
        markRelayConnection(socket, '1.2.3.4\n"admin" signed in');
        expect(clientOrigin(request(socket, '')).address).toMatch(/^relay:[0-9a-f.:]+$/i);
        const empty = {};
        markRelayConnection(empty, '');
        expect(clientOrigin(request(empty, '')).address).toBe('relay:unknown');
    });
});

// Behind a reverse proxy the server trusts X-Forwarded-For, so this is where a
// relay visitor could otherwise pass for someone else.
describe('relay visitors on a server that trusts a proxy', () => {
    let server: ApiServer;
    let raw: TestDatabase;
    let relay: net.Server;
    let reported: string;
    /** The key the relay's connections prove, as the gate would find it. */
    const computerKey = createDeviceKey();
    const proved = devicePublicKeyHash(devicePublicKey(computerKey))!;

    beforeEach(async () => {
        raw = new TestDatabase();
        const service = new DatabaseService();
        service.setDb(raw);
        await service.migrate({ skipBackup: true });
        await service.ensureAdminUser(PASSWORD);
        server = new ApiServer(service, os.tmpdir(), undefined, undefined, { requireDevice: true, behindProxy: true });
        await server.start(0, '127.0.0.1');
        reported = '203.0.113.9';
        relay = net.createServer((socket) => {
            markRelayConnection(socket, reported, proved);
            (server as any).fastify.server.emit('connection', socket);
        });
        await new Promise<void>((resolve) => relay.listen(0, '127.0.0.1', resolve));
    });

    afterEach(async () => {
        delete process.env['STRICT_ADMIN_IP'];
        await new Promise((resolve) => relay.close(resolve));
        await server.close();
    });

    const post = (port: number, path: string, body: unknown, headers: Record<string, string> = {}) =>
        new Promise<{ status: number; body: any }>((resolve, reject) => {
            const req = http.request({
                host: '127.0.0.1', port, method: 'POST', path, agent: false,
                headers: { 'content-type': 'application/json', 'x-forwarded-for': '127.0.0.1', ...headers }
            }, (res) => {
                let text = '';
                res.on('data', (chunk) => { text += chunk; });
                res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) }));
            });
            req.on('error', reject);
            req.end(JSON.stringify(body));
        });
    const relayPort = () => (relay.address() as AddressInfo).port;
    const directPort = () => ((server as any).fastify.server.address() as AddressInfo).port;

    // Short codes work only on the clinic network; join links are in join-link.spec.
    async function join() {
        const { code } = server.issueJoinCode({ createdBy: null });
        const joined = await post(directPort(), '/api/devices/join', { code, name: 'Laptop', publicKey: devicePublicKey(computerKey) });
        expect(joined.status).toBe(200);
        return { [DEVICE_HEADER]: joined.body.deviceToken as string };
    }

    it('ignores a forged local address, and records the reported one as such', async () => {
        const device = await join();

        process.env['STRICT_ADMIN_IP'] = 'true';
        const credentials = { username: 'admin', password: PASSWORD };
        expect((await post(relayPort(), '/api/auth/login', credentials, device)).status).toBe(403);
        reported = '127.0.0.1';
        expect((await post(relayPort(), '/api/auth/login', credentials, device)).status).toBe(403);
        expect((await post(directPort(), '/api/auth/login', credentials, device)).status).toBe(200);
    });

    it('limits failed sign-ins by computer, whatever addresses the relay reports', async () => {
        const device = await join();
        for (let i = 0; i < 30; i++) {
            reported = `198.51.100.${i}`;
            expect((await post(relayPort(), '/api/auth/login', { username: `user${i}`, password: 'x' }, device)).status).toBe(401);
        }
        reported = '198.51.100.99';
        expect((await post(relayPort(), '/api/auth/login', { username: 'someone', password: 'x' }, device)).status).toBe(429);
        expect((await post(directPort(), '/api/auth/login', { username: 'admin', password: PASSWORD }, device)).status).toBe(200);
    });
});
