import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as net from 'node:net';
import * as tls from 'node:tls';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseService } from '../services/DatabaseService';
import { TestDatabase } from '../testing/TestDatabase';
import { ApiServer } from '../../server/app';
import { certificateFingerprint, generateSelfSignedCertificate } from '../../server/tls';
import { formatJoinCode } from '../../shared/join-code';
import { ServerClient, type SessionTokens } from '../../shared/server-client';
import { joinServer } from './join';
import { createPinnedTransport, normalizeServerUrl } from './pinned-transport';
import { registerDeviceKey } from './register-device-key';
import { devicePublicKey, devicePublicKeyHash } from '../../shared/device-key';
import { markRelayConnection } from '../../server/client-origin';
import * as crypto from 'node:crypto';
import { ClientStreams, sanitizeRendererRequest } from './client-bridge';
import { forgetServerConnection, hasServerConnection, loadServerConnection, saveServerConnection, type SecretCipher, type ServerConnection } from './connection-store';
import { handleJoinRequest } from './join-ipc';

delete process.env['JWT_SECRET'];
const PASSWORD = 'correct horse battery staple';

const fakeCipher: SecretCipher = {
    available: () => true,
    encrypt: (plain) => Buffer.from(plain).toString('base64').split('').reverse().join(''),
    decrypt: (sealed) => Buffer.from(sealed.split('').reverse().join(''), 'base64').toString()
};

function memoryTokens() {
    let value: SessionTokens | null = null;
    return { get: () => value, set: (t: SessionTokens | null) => { value = t; } };
}

describe('normalizeServerUrl', () => {
    it('accepts host, host:port and https URLs', () => {
        expect(normalizeServerUrl('nalamdesk.clinic.in')).toBe('https://nalamdesk.clinic.in');
        expect(normalizeServerUrl(' 192.168.1.20:3443 ')).toBe('https://192.168.1.20:3443');
        expect(normalizeServerUrl('https://server.local/')).toBe('https://server.local');
    });
    it('refuses plain HTTP, credentials, paths and junk', () => {
        expect(normalizeServerUrl('http://server.local')).toBeNull();
        expect(normalizeServerUrl('https://user:pw@server.local')).toBeNull();
        expect(normalizeServerUrl('https://server.local/api')).toBeNull();
        expect(normalizeServerUrl('')).toBeNull();
        expect(normalizeServerUrl('https://')).toBeNull();
    });
});

describe('sanitizeRendererRequest', () => {
    it('passes API requests with allowed headers only', () => {
        expect(sanitizeRendererRequest({
            method: 'POST', path: '/api/ipc/getQueue', body: '[]',
            headers: { Authorization: 'Bearer t', 'X-NalamDesk-Device': 'stolen', Cookie: 'x', 'content-type': 'application/json' }
        })).toEqual({ method: 'POST', path: '/api/ipc/getQueue', body: '[]', headers: { authorization: 'Bearer t', 'content-type': 'application/json' } });
    });
    it('refuses other paths, methods and header injection', () => {
        expect(sanitizeRendererRequest({ method: 'GET', path: '/index.html', headers: {} })).toBeNull();
        expect(sanitizeRendererRequest({ method: 'GET', path: '/api/../secret', headers: {} })).toBeNull();
        expect(sanitizeRendererRequest({ method: 'PUT', path: '/api/ipc/x', headers: {} })).toBeNull();
        expect(sanitizeRendererRequest({ method: 'GET', path: 'https://evil/api/x', headers: {} })).toBeNull();
        expect(sanitizeRendererRequest({ method: 'GET', path: '/api/x', headers: { authorization: 'a\r\nx: y' } })?.headers).toEqual({});
        expect(sanitizeRendererRequest(null)).toBeNull();
    });
});

describe('connection store', () => {
    it('keeps the device credential sealed on disk and can forget it', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nd-client-'));
        const connection = {
            serverUrl: 'https://server.local', deviceId: 'd1', deviceName: 'Front desk', deviceToken: 'secret-token',
            pinnedCert: null, fingerprint256: null, joinedAt: 1
        };
        expect(hasServerConnection(dir)).toBe(false);
        saveServerConnection(dir, connection, fakeCipher);
        expect(hasServerConnection(dir)).toBe(true);
        expect(fs.readFileSync(path.join(dir, 'server-connection.json'), 'utf8')).not.toContain('secret-token');
        expect(loadServerConnection(dir, fakeCipher)).toEqual(connection);
        forgetServerConnection(dir);
        expect(hasServerConnection(dir)).toBe(false);
        expect(loadServerConnection(dir, fakeCipher)).toBeNull();
    });

    it('refuses to store the credential without a keychain', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nd-client-'));
        expect(() => saveServerConnection(dir, {
            serverUrl: 'https://s', deviceId: 'd', deviceName: 'n', deviceToken: 't', pinnedCert: null, fingerprint256: null, joinedAt: 1
        }, { ...fakeCipher, available: () => false })).toThrow('SECURE_STORAGE_UNAVAILABLE');
    });
});

describe('client mode against a real NalamDesk Server', () => {
    let server: ApiServer;
    let serverUrl: string;
    let cert: string;
    let key: string;
    let fingerprint: string;

    beforeAll(() => {
        const generated = generateSelfSignedCertificate({ hostnames: ['localhost', '127.0.0.1'] });
        cert = generated.cert;
        key = generated.key;
        fingerprint = certificateFingerprint(cert);
    });

    afterEach(async () => {
        await server?.close();
    });

    async function startServer() {
        const raw = new TestDatabase();
        const db = new DatabaseService();
        db.setDb(raw);
        await db.migrate({ skipBackup: true });
        await db.ensureAdminUser(PASSWORD);
        server = new ApiServer(db, os.tmpdir(), undefined, undefined, {
            requireDevice: true,
            tls: { key, cert, selfSigned: true, fingerprint256: fingerprint }
        });
        await server.start(0, '127.0.0.1');
        const port = (server as any).fastify.server.address().port as number;
        serverUrl = `https://127.0.0.1:${port}`;
        return db;
    }

    it('joins with a pinned certificate, signs in, calls the API and follows events', async () => {
        const db = await startServer();
        const saved: any = db.savePatient({ name: 'Client Patient', age: 30, gender: 'Female', mobile: '9876500002' });
        const patientId = Number(saved?.id ?? saved?.lastInsertRowid);

        const { code } = server.issueJoinCode({ createdBy: null });
        const joined = await joinServer({ serverUrl: serverUrl.replace('https://', ''), code, deviceName: 'Reception' });
        expect(joined.ok).toBe(true);
        if (!joined.ok) return;
        expect(joined.connection).toMatchObject({ serverUrl, deviceName: 'Reception', fingerprint256: fingerprint });
        expect(joined.connection.pinnedCert).toContain('BEGIN CERTIFICATE');

        // The code works once.
        expect(await joinServer({ serverUrl, code, deviceName: 'Again' })).toEqual({ ok: false, error: 'INVALID_CODE' });

        const transport = createPinnedTransport(joined.connection);
        const client = new ServerClient({ transport, tokens: memoryTokens() });
        expect((await client.hello()).requireDevice).toBe(true);
        expect(await client.login('admin', PASSWORD)).toMatchObject({ ok: true, user: { username: 'admin' } });

        const abort = new AbortController();
        const topics: string[] = [];
        const watching = client.watchEvents((event) => {
            topics.push(event.topic);
            if (event.topic === 'queue') abort.abort();
        }, abort.signal);
        await new Promise((resolve) => setTimeout(resolve, 100));
        await client.invoke('addToQueue', [{ patientId, priority: 1 }]);
        await watching;
        expect(topics).toContain('queue');
        const queue = await client.invoke<any[]>('getQueue', []);
        expect(queue.some((entry) => entry.patient_id === patientId)).toBe(true);

        // The admin removes the computer: the client is told so.
        expect(server.revokeDevice(joined.connection.deviceId, null)).toBe(true);
        await expect(client.invoke('getQueue', [])).rejects.toThrow();
        expect(client.connectionState.kind).toBe('device-revoked');
    });

    it('streams through the main-process bridge and closes on request', async () => {
        await startServer();
        const { code } = server.issueJoinCode({ createdBy: null });
        const joined = await joinServer({ serverUrl, code, deviceName: 'Doctor room' });
        if (!joined.ok) throw new Error(joined.error);
        const transport = createPinnedTransport(joined.connection);
        const client = new ServerClient({ transport, tokens: memoryTokens() });
        await client.login('admin', PASSWORD);
        const login = await transport.request({
            method: 'POST', path: '/api/auth/login', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ username: 'admin', password: PASSWORD })
        });
        const token = JSON.parse(login.body).token;

        const streams = new ClientStreams(() => transport);
        const chunks: string[] = [];
        const ended = new Promise<{ status: number }>((resolve) => {
            expect(streams.start('s1', { method: 'GET', path: '/api/events', headers: { authorization: `Bearer ${token}` } }, {
                chunk: (_id, text) => {
                    chunks.push(text);
                    if (text.includes('retry:')) streams.stop('s1');
                },
                end: (_id, result) => resolve(result)
            })).toBe(true);
        });
        expect((await ended).status).toBe(200);
        expect(chunks.join('')).toContain('retry: 3000');
        expect(streams.start('s2', { method: 'POST', path: '/api/events', headers: {} }, { chunk: () => undefined, end: () => undefined })).toBe(false);
    });

    const keyOf = (id: string) => server.authStore!.getDeviceKey(id);
    const hello = { 'content-type': 'application/json' };

    it('registers the key of a computer when it joins, and keeps it sealed', async () => {
        await startServer();
        const joined = await joinServer({ serverUrl, code: server.issueJoinCode({ createdBy: null }).code, deviceName: 'Lab' });
        if (!joined.ok) throw new Error(joined.error);
        const { deviceId, deviceKey } = joined.connection;
        expect(keyOf(deviceId)).toBe(devicePublicKeyHash(devicePublicKey(deviceKey!)));

        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nd-key-'));
        const cipher: SecretCipher = {
            available: () => true,
            encrypt: (plain) => Buffer.from(plain).toString('base64'),
            decrypt: (sealed) => Buffer.from(sealed, 'base64').toString()
        };
        saveServerConnection(dir, joined.connection, cipher);
        expect(fs.readFileSync(path.join(dir, 'server-connection.json'), 'utf8')).not.toContain('PRIVATE KEY');
        expect(loadServerConnection(dir, cipher)).toEqual(joined.connection);
    });

    it('registers a key for a computer that joined before keys, once', async () => {
        await startServer();
        const joined = await joinServer({ serverUrl, code: server.issueJoinCode({ createdBy: null }).code, deviceName: 'Old' });
        if (!joined.ok) throw new Error(joined.error);
        const { deviceKey: _joinKey, ...old } = joined.connection;
        // As an earlier version left it: no key on either side.
        (server.authStore as any).handle().prepare('UPDATE joined_devices SET public_key_sha256 = NULL').run();

        const transport = createPinnedTransport(old);
        const saved: ServerConnection[] = [];
        expect(await registerDeviceKey(old, transport, (next) => saved.push(next))).toBe('registered');
        expect(saved).toHaveLength(1);
        const key = saved[0].deviceKey!;
        expect(keyOf(old.deviceId)).toBe(devicePublicKeyHash(devicePublicKey(key)));
        expect(await registerDeviceKey(saved[0], transport, () => { throw new Error('saved again'); })).toBe('registered');

        // The credential alone cannot swap the key.
        expect(await registerDeviceKey(old, transport, () => undefined)).toBe('refused');
        expect(keyOf(old.deviceId)).toBe(devicePublicKeyHash(devicePublicKey(key)));
    });

    it('takes a key only from a joined computer, only a P-256 one, and never over the relay', async () => {
        await startServer();
        const joined = await joinServer({ serverUrl, code: server.issueJoinCode({ createdBy: null }).code, deviceName: 'PC' });
        if (!joined.ok) throw new Error(joined.error);
        const send = (publicKey: unknown, token: string | null) => createPinnedTransport({ ...joined.connection, deviceToken: token })
            .request({ method: 'POST', path: '/api/devices/key', headers: hello, body: JSON.stringify({ publicKey }) });
        const good = devicePublicKey(joined.connection.deviceKey!);
        const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64');

        expect((await send(good, null)).status).toBe(401);
        expect((await send('not a key', joined.connection.deviceToken)).status).toBe(400);
        expect((await send(rsa, joined.connection.deviceToken)).status).toBe(400);
        (server as any).fastify.server.prependListener('secureConnection',
            (socket: object) => markRelayConnection(socket, '203.0.113.9', devicePublicKeyHash(good)));
        expect((await send(good, joined.connection.deviceToken)).status).toBe(403);
    });

    it('refuses a server whose certificate does not match the code', async () => {
        await startServer();
        const { code } = server.issueJoinCode({ createdBy: null });
        const other = certificateFingerprint(generateSelfSignedCertificate({ hostnames: ['localhost'] }).cert);
        const forged = formatJoinCode(code.replace(/-/g, '').slice(0, 8), other);
        expect(await joinServer({ serverUrl, code: forged, deviceName: 'x' })).toEqual({ ok: false, error: 'WRONG_SERVER' });
    });

    it('refuses a pinned connection when the server certificate changes', async () => {
        await startServer();
        const other = generateSelfSignedCertificate({ hostnames: ['127.0.0.1'] });
        const transport = createPinnedTransport({ serverUrl, pinnedCert: other.cert });
        await expect(transport.request({ method: 'GET', path: '/api/server/hello', headers: {} }))
            .rejects.toThrow('CERTIFICATE_PIN_MISMATCH');
    });

    it('sends nothing to a server with another key', async () => {
        const impostor = generateSelfSignedCertificate({ hostnames: ['127.0.0.1'] });
        const received: string[] = [];
        const other = tls.createServer({ key: impostor.key, cert: impostor.cert }, (socket) => {
            socket.on('data', (chunk) => received.push(chunk.toString()));
            socket.on('error', () => undefined);
        });
        await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
        try {
            const address = `https://127.0.0.1:${(other.address() as net.AddressInfo).port}`;
            const transport = createPinnedTransport({ serverUrl: address, pinnedCert: cert, deviceToken: 'ndd_secret.value' });
            await expect(transport.request({ method: 'POST', path: '/api/auth/login', headers: {}, body: '{"password":"x"}' }))
                .rejects.toThrow('CERTIFICATE_PIN_MISMATCH');
            await expect(transport.stream({ method: 'GET', path: '/api/events', headers: {} }, () => undefined, new AbortController().signal))
                .rejects.toThrow('CERTIFICATE_PIN_MISMATCH');
            await new Promise((resolve) => setTimeout(resolve, 100));
            expect(received).toEqual([]);
        } finally {
            other.close();
        }
    });

    it('keeps trusting a renewed or expired certificate of the pinned key', async () => {
        const first = generateSelfSignedCertificate({ hostnames: ['127.0.0.1'], now: new Date('2015-01-01') });
        const renewed = generateSelfSignedCertificate({ hostnames: ['127.0.0.1'], key: first.key });
        expect(certificateFingerprint(renewed.cert)).not.toBe(certificateFingerprint(first.cert));
        ({ cert, key } = renewed);
        fingerprint = certificateFingerprint(cert);
        await startServer();
        // Joined before the renewal: the old certificate, long expired, is what was saved.
        const transport = createPinnedTransport({ serverUrl, pinnedCert: first.cert });
        const res = await transport.request({ method: 'GET', path: '/api/server/hello', headers: {} });
        expect(res.status).toBe(200);
    });

    it('gives up on a server that never finishes the TLS handshake', async () => {
        const silent = net.createServer((socket) => socket.on('error', () => undefined));
        await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
        try {
            const address = `https://127.0.0.1:${(silent.address() as net.AddressInfo).port}`;
            const transport = createPinnedTransport({ serverUrl: address, pinnedCert: cert, timeoutMs: 200 });
            await expect(transport.request({ method: 'GET', path: '/api/server/hello', headers: {} })).rejects.toThrow('TIMEOUT');
        } finally {
            silent.close();
        }
    });

    it('reports bad input and unreachable servers', async () => {
        expect(await joinServer({ serverUrl: 'http://x', code: 'AAAAA-AAAAA-AAAAA-AAAAA', deviceName: '' })).toEqual({ ok: false, error: 'INVALID_ADDRESS' });
        expect(await joinServer({ serverUrl: 'server.local', code: 'nope', deviceName: '' })).toEqual({ ok: false, error: 'INVALID_CODE' });
        const pinnedCode = formatJoinCode('ABCDEFGH', fingerprint);
        expect(await joinServer({ serverUrl: 'https://127.0.0.1:1', code: pinnedCode, deviceName: '' })).toEqual({ ok: false, error: 'UNREACHABLE' });
    });

    it('saves the connection and restarts after a join from the first-run screen', async () => {
        await startServer();
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nd-client-'));
        let restarted = false;
        const deps = { userDataPath: dir, cipher: fakeCipher, canJoin: () => true, restart: () => { restarted = true; } };
        const { code } = server.issueJoinCode({ createdBy: null });
        const result = await handleJoinRequest({ serverUrl, code, deviceName: 'Lab' }, deps);
        expect(result).toEqual({ ok: true, serverUrl, deviceName: 'Lab' });
        expect(loadServerConnection(dir, fakeCipher)?.deviceName).toBe('Lab');
        await new Promise((resolve) => setTimeout(resolve, 800));
        expect(restarted).toBe(true);
        expect(await handleJoinRequest({ serverUrl, code, deviceName: 'Lab' }, { ...deps, canJoin: () => false }))
            .toEqual({ ok: false, error: 'ALREADY_SET_UP' });
    });
});
