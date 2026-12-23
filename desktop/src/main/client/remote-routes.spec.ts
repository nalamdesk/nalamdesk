// The app reaching one server two ways: the clinic's network and a relay.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';
import { DatabaseService } from '../services/DatabaseService';
import { startFakeRelay } from '../testing/FakeRelay';
import { TestDatabase } from '../testing/TestDatabase';
import { PROTOCOL_HEADER, PROTOCOL_VERSION } from '../../shared/protocol';
import { formatJoinLink, parseJoinLink } from '../../shared/join-link';
import type { ServerTransport } from '../../shared/server-client';
import { ApiServer } from '../../server/app';
import { issueJoinLink } from '../../server/network';
import { ensureRelayKeys } from '../../server/relay-keys';
import { RemoteAccess, remoteEndpoint } from '../../server/remote/remote-access';
import { readState, turnOff, turnOn } from '../../server/remote/settings';
import { certificateFingerprint, generateSelfSignedCertificate } from '../../server/tls';
import type { ServerConnection } from './connection-store';
import { joinServer } from './join';
import { createPinnedTransport } from './pinned-transport';
import { registerDeviceKey } from './register-device-key';

delete process.env['JWT_SECRET'];

const PASSWORD = 'correct horse battery staple';
const hello = { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION), 'content-type': 'application/json' };

describe('a computer and its two ways to the server', () => {
    let database: TestDatabase;
    let server: ApiServer;
    let remote: RemoteAccess;
    let relay: Awaited<ReturnType<typeof startFakeRelay>>;
    let dataDir: string;
    let lanUrl: string;

    beforeEach(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'routes-'));
        database = new TestDatabase();
        const service = new DatabaseService();
        service.setDb(database);
        await service.migrate({ skipBackup: true });
        await service.ensureAdminUser(PASSWORD);
        const lan = generateSelfSignedCertificate({ hostnames: ['localhost'] });
        server = new ApiServer(service, os.tmpdir(), undefined, undefined, {
            requireDevice: true,
            tls: { ...lan, selfSigned: true, fingerprint256: certificateFingerprint(lan.cert) }
        });
        await server.start(0, '127.0.0.1');
        lanUrl = `https://127.0.0.1:${((server as any).fastify.server.address() as AddressInfo).port}`;
        server.remoteEndpoint = () => remoteEndpoint(dataDir, server.authStore!);
        relay = await startFakeRelay();
        remote = new RemoteAccess({
            dataDir, store: server.authStore!, hosted: false,
            accept: (socket) => server.acceptRelayConnection(socket),
            audit: () => undefined, log: () => undefined, intervalMs: 50, retryDelayMs: () => 50
        });
        remote.start();
    });

    afterEach(async () => {
        remote.stop();
        relay.close();
        await server.close();
        database.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    async function turnItOn() {
        turnOn(dataDir, relay.address);
        for (let i = 0; i < 500 && readState(dataDir)?.state !== 'connected'; i++) await new Promise((r) => setTimeout(r, 10));
        expect(readState(dataDir)?.state).toBe('connected');
    }

    /** The relay is reached at 127.0.0.1 here, whatever the clinic's name. */
    const viaFakeRelay = (host: string) => host.replace(/^[^:]+(:\d+)?$/, `127.0.0.1:${relay.visitorPort}`);

    const transportFor = (connection: ServerConnection, timeoutMs?: number) => createPinnedTransport({
        timeoutMs,
        serverUrl: connection.serverUrl,
        pinnedCert: connection.pinnedCert,
        deviceToken: connection.deviceToken,
        deviceKey: connection.deviceKey,
        relay: connection.relay ? { ...connection.relay, host: viaFakeRelay(connection.relay.host) } : null
    });

    async function joinOnTheClinicNetwork(): Promise<ServerConnection> {
        const joined = await joinServer({ serverUrl: lanUrl, code: server.issueJoinCode({ createdBy: null }).code, deviceName: 'PC' });
        if (!joined.ok) throw new Error(joined.error);
        return joined.connection;
    }

    async function register(connection: ServerConnection): Promise<ServerConnection> {
        let saved = connection;
        expect(await registerDeviceKey(connection, transportFor(connection), (next) => { saved = next; })).toBe('registered');
        return saved;
    }

    /** Signs in and reports the address the server saw. */
    async function reach(transport: ServerTransport): Promise<string> {
        const res = await transport.request({
            method: 'POST', path: '/api/auth/login', headers: hello, body: JSON.stringify({ username: 'admin', password: PASSWORD })
        });
        expect(res.status).toBe(200);
        return (database.prepare('SELECT ip FROM server_sessions ORDER BY rowid DESC LIMIT 1').get() as { ip: string }).ip;
    }

    async function closedPort(): Promise<number> {
        const probe = net.createServer();
        await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
        const { port } = probe.address() as AddressInfo;
        await new Promise((resolve) => probe.close(resolve));
        return port;
    }

    it('learns the way from outside on the clinic network, and forgets it when it is withdrawn', async () => {
        const joined = await joinOnTheClinicNetwork();
        expect((await register(joined)).relay).toBeUndefined();

        await turnItOn();
        const informed = await register(joined);
        // With the port, because this relay is not on 443.
        const port = relay.address.split('#')[0]!.split(':')[1];
        expect(informed.relay).toEqual({ host: `${readState(dataDir)!.name}:${port}`, serverKey: expect.stringMatching(/^[0-9a-f]{64}$/) });

        turnOff(dataDir);
        expect((await register(informed)).relay).toBeUndefined();
    });

    it('uses the clinic network while it answers, and the relay when it does not', async () => {
        await turnItOn();
        const connection = await register(await joinOnTheClinicNetwork());

        expect(await reach(transportFor(connection))).toBe('127.0.0.1');

        const away = transportFor({ ...connection, serverUrl: `https://127.0.0.1:${await closedPort()}` });
        expect(await reach(away)).toBe('relay:198.51.100.7');
        expect(await reach(away)).toBe('relay:198.51.100.7');
    });

    it('turns to the relay when something else answers at the clinic address', async () => {
        await turnItOn();
        const connection = await register(await joinOnTheClinicNetwork());
        const stranger = generateSelfSignedCertificate({ hostnames: ['localhost'] });
        let heard = 0;
        const tls = await import('node:tls');
        const other = tls.createServer({ key: stranger.key, cert: stranger.cert }, (socket) => {
            socket.on('data', (data) => { heard += data.length; });
            socket.on('error', () => undefined);
        });
        await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));

        const url = `https://127.0.0.1:${(other.address() as AddressInfo).port}`;
        expect(await reach(transportFor({ ...connection, serverUrl: url }))).toBe('relay:198.51.100.7');
        expect(heard).toBe(0);
        other.close();
    });

    /**
     * The clinic address as a computer meets it: the server while `there`,
     * and otherwise something that accepts and never answers.
     */
    async function clinicAddress() {
        const state = { there: true, tried: 0, url: '' };
        const open = new Set<net.Socket>();
        const door = net.createServer((socket) => {
            state.tried++;
            open.add(socket);
            socket.on('error', () => undefined);
            if (!state.there) return;
            const through = net.connect(Number(new URL(lanUrl).port), '127.0.0.1');
            through.on('error', () => socket.destroy());
            socket.on('close', () => through.destroy());
            socket.pipe(through).pipe(socket);
        });
        await new Promise<void>((resolve) => door.listen(0, '127.0.0.1', resolve));
        state.url = `https://127.0.0.1:${(door.address() as AddressInfo).port}`;
        return Object.assign(state, {
            close: () => {
                for (const socket of open) socket.destroy();
                door.close();
            }
        });
    }

    it('reuses a relay connection, and waits for the clinic address only once', async () => {
        await turnItOn();
        const connection = await register(await joinOnTheClinicNetwork());
        const clinic = await clinicAddress();
        const later = vi.spyOn(Date, 'now');
        try {
            clinic.there = false;
            const transport = transportFor({ ...connection, serverUrl: clinic.url });
            expect(await reach(transport)).toBe('relay:198.51.100.7');
            expect(await reach(transport)).toBe('relay:198.51.100.7');
            expect(relay.seen.visitors).toBe(1);
            expect(clinic.tried).toBe(1);

            // Time to look for the clinic again: the request does not wait for that.
            const now = performance.timeOrigin + performance.now();
            later.mockReturnValue(now + 31_000);
            const started = performance.now();
            expect(await reach(transport)).toBe('relay:198.51.100.7');
            expect(performance.now() - started).toBeLessThan(2000);
            await vi.waitFor(() => expect(clinic.tried).toBe(2));

            // Back in the clinic: the next look finds the server, and requests follow.
            clinic.there = true;
            await new Promise((resolve) => setTimeout(resolve, 2700));
            later.mockReturnValue(now + 62_000);
            await vi.waitFor(async () => expect(await reach(transport)).toBe('127.0.0.1'), { timeout: 5000, interval: 100 });
        } finally {
            later.mockRestore();
            clinic.close();
        }
    }, 30_000);

    it('drops the other kept connections once one of them has gone dead', async () => {
        await turnItOn();
        const connection = await register(await joinOnTheClinicNetwork());
        const away = transportFor({ ...connection, serverUrl: `https://127.0.0.1:${await closedPort()}` }, 2000);
        await Promise.all([reach(away), reach(away)]);
        expect(relay.seen.visitors).toBe(2);

        relay.swallow();
        await expect(reach(away)).rejects.toThrow('TIMEOUT');
        expect(await reach(away)).toBe('relay:198.51.100.7');
        expect(relay.seen.visitors).toBe(3);
    }, 20_000);

    /** A link as the admin would send it, with the fake relay's address. */
    function newLink() {
        ensureRelayKeys(server.authStore!, { hosted: false });
        const issued = issueJoinLink(server.authStore!, remoteEndpoint(dataDir, server.authStore!)!, { createdBy: null, deviceName: 'Dr Rao' });
        const link = parseJoinLink(issued.link)!;
        return { ...link, host: viaFakeRelay(link.host) };
    }

    it('joins from outside with a link, and keeps using the key it then made', async () => {
        await turnItOn();

        const joined = await joinServer({ serverUrl: '', code: formatJoinLink(newLink()), deviceName: 'ignored' });
        if (!joined.ok) throw new Error(joined.error);

        expect(joined.connection).toMatchObject({ deviceName: 'Dr Rao', pinnedCert: null, serverUrl: `https://${joined.connection.relay!.host}` });
        const transport = createPinnedTransport({ ...joined.connection });
        expect(await reach(transport)).toBe('relay:198.51.100.7');
    });

    it('does not use a link against a server with another key, or one that is not a key', async () => {
        await turnItOn();
        const link = newLink();

        const wrong = { ...link, serverKey: Buffer.alloc(32, 1).toString('base64url') };
        expect(await joinServer({ serverUrl: '', code: formatJoinLink(wrong), deviceName: 'PC' }))
            .toEqual({ ok: false, error: 'UNREACHABLE' });
        const broken = { ...link, oneTimeKey: Buffer.alloc(32).toString('base64url') };
        expect(await joinServer({ serverUrl: '', code: formatJoinLink(broken), deviceName: 'PC' }))
            .toEqual({ ok: false, error: 'INVALID_CODE' });
        // Neither used the link up.
        expect((await joinServer({ serverUrl: '', code: formatJoinLink(link), deviceName: 'PC' })).ok).toBe(true);
    });
});
