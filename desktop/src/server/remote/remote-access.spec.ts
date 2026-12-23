import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import * as tls from 'node:tls';
import ssh2 from 'ssh2';
import type { Connection } from 'ssh2';
import { DatabaseService } from '../../main/services/DatabaseService';
import { TestDatabase } from '../../main/testing/TestDatabase';
import { createDeviceKey, deviceKeyFromScalar, devicePublicKey } from '../../shared/device-key';
import { parseJoinLink } from '../../shared/join-link';
import { DEVICE_HEADER } from '../../shared/protocol';
import { ApiServer } from '../app';
import { issueJoinLink } from '../network';
import { readRelayKeys } from '../relay-keys';
import { certificateFingerprint, generateSelfSignedCertificate } from '../tls';
import { clinicLabel, hostKeyFingerprint, parseRelayAddress } from './relay-address';
import { RemoteAccess } from './remote-access';
import { readSettings, readState, turnOff, turnOn } from './settings';
import { sshKeyPair } from './ssh-key';

delete process.env['JWT_SECRET'];

const PASSWORD = 'correct horse battery staple';

/** Enough of a relay: one clinic, and every visitor goes to it. */
async function startRelay() {
    const hostKey = ssh2.utils.generateKeyPairSync('ed25519').private;
    const parsed = ssh2.utils.parseKey(hostKey) as ssh2.ParsedKey;
    const seen = { users: [] as string[], refuse: null as string | null, label: '' };
    let clinic: Connection | null = null;
    const ssh = new ssh2.Server({ hostKeys: [hostKey] }, (client) => {
        let label = '';
        client.on('error', () => undefined);
        client.on('authentication', (ctx) => {
            if (ctx.method !== 'publickey') return ctx.reject(['publickey']);
            const key = ssh2.utils.parseKey(`ssh-ed25519 ${ctx.key.data.toString('base64')}`) as ssh2.ParsedKey;
            if (ctx.signature && key.verify(ctx.blob!, ctx.signature, ctx.hashAlgo) !== true) return ctx.reject(['publickey']);
            label = clinicLabel(ctx.key.data.subarray(ctx.key.data.length - 32));
            if (ctx.signature) seen.users.push(ctx.username);
            ctx.accept();
        });
        client.on('ready', () => {
            client.on('request', (accept, reject, name, info) => {
                if (name !== 'tcpip-forward' || seen.refuse || (info as { bindAddr: string }).bindAddr !== label) return reject?.();
                clinic = client;
                seen.label = label;
                accept?.();
            });
            client.on('session', (acceptSession) => {
                acceptSession().on('exec', (accept) => {
                    const stream = accept();
                    stream.write(`${seen.refuse ?? 'ok'}\n`);
                    stream.exit(0);
                    stream.end();
                });
            });
        });
        client.on('close', () => { if (clinic === client) clinic = null; });
    });
    const visitors = net.createServer((socket) => {
        socket.on('error', () => undefined);
        if (!clinic) return void socket.destroy();
        clinic.forwardOut(seen.label, 443, '198.51.100.7', 5000, (error, channel) => {
            if (error) return void socket.destroy();
            channel.on('error', () => undefined);
            channel.on('close', () => socket.destroy());
            socket.on('close', () => channel.close());
            socket.pipe(channel).pipe(socket);
        });
    });
    await new Promise<void>((resolve) => ssh.listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => visitors.listen(0, '127.0.0.1', resolve));
    return {
        seen,
        address: `127.0.0.1:${(ssh.address() as net.AddressInfo).port}#${hostKeyFingerprint(parsed.getPublicSSH())}`,
        visitorPort: (visitors.address() as net.AddressInfo).port,
        dropClinic: () => clinic?.end(),
        close: () => {
            clinic?.end();
            ssh.close();
            visitors.close();
        }
    };
}

async function until(check: () => boolean, what: string): Promise<void> {
    for (let i = 0; i < 500; i++) {
        if (check()) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`Never happened: ${what}`);
}

describe('relay address and names', () => {
    it('reads an address, and nothing else', () => {
        const key = 'k'.repeat(43);
        expect(parseRelayAddress(` Relay.Example.org#${key}\n`)).toEqual({ domain: 'relay.example.org', port: 443, hostKeys: [key] });
        expect(parseRelayAddress(`r.example:8443#${key},${key}`)).toEqual({ domain: 'r.example', port: 8443, hostKeys: [key, key] });
        for (const junk of ['', 'relay.example.org', `#${key}`, `relay.example.org#${key.slice(1)}`, `a b#${key}`,
            `relay.example.org:0#${key}`, `relay.example.org:70000#${key}`, `https://relay.example.org#${key}`]) {
            expect(parseRelayAddress(junk), junk).toBeNull();
        }
    });

    it('names a clinic as the protocol does', () => {
        // The same vector as the relay's tests: a public key of 32 zero bytes.
        expect(clinicLabel(Buffer.alloc(32))).toBe('apzciwcpc6psq4a2jdvqoex4oa');
    });

    it('hands the stored key to ssh2 in a form it reads', () => {
        const pem = crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
        const pair = sshKeyPair(pem);
        const parsed = ssh2.utils.parseKey(pair.privateKey) as ssh2.ParsedKey;
        expect(parsed.type).toBe('ssh-ed25519');
        expect(parsed.getPublicSSH().subarray(-32)).toEqual(pair.publicKey);
    });
});

describe('remote access', () => {
    let database: TestDatabase;
    let server: ApiServer;
    let remote: RemoteAccess;
    let relay: Awaited<ReturnType<typeof startRelay>>;
    let dataDir: string;
    let audits: string[];
    let details: string[];
    const sockets: tls.TLSSocket[] = [];

    beforeEach(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-'));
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
        relay = await startRelay();
        audits = [];
        details = [];
        remote = new RemoteAccess({
            dataDir,
            store: server.authStore!,
            hosted: false,
            accept: (socket) => server.acceptRelayConnection(socket),
            audit: (action, detail) => { audits.push(action); details.push(detail); },
            log: () => undefined,
            intervalMs: 50,
            retryDelayMs: () => 50
        });
        remote.start();
    });

    afterEach(async () => {
        for (const socket of sockets.splice(0)) socket.destroy();
        remote.stop();
        relay.close();
        await server.close();
        database.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const connected = () => until(() => readState(dataDir)?.state === 'connected', 'connected');

    async function turnItOn() {
        turnOn(dataDir, relay.address);
        await connected();
    }

    /** A computer's TLS connection through the relay, proving `privateKey`. */
    function visit(privateKey: string | null, options: tls.ConnectionOptions = {}): Promise<tls.TLSSocket> {
        const identity = privateKey
            ? { key: privateKey, cert: generateSelfSignedCertificate({ hostnames: ['computer'], key: privateKey }).cert }
            : {};
        return new Promise((resolve, reject) => {
            const socket = tls.connect({
                host: '127.0.0.1', port: relay.visitorPort, rejectUnauthorized: false, ...identity, ...options
            });
            sockets.push(socket);
            socket.on('error', reject);
            socket.once('secureConnect', () => resolve(socket));
        });
    }

    function send(socket: tls.TLSSocket, method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
        return new Promise<{ status: number; body: any }>((resolve, reject) => {
            const req = http.request({
                method, path: url, createConnection: () => socket,
                headers: { ...(body ? { 'content-type': 'application/json' } : {}), connection: 'keep-alive', ...headers }
            }, (res) => {
                let text = '';
                res.on('data', (chunk) => { text += chunk; });
                res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) }));
            });
            req.on('error', reject);
            req.end(body ? JSON.stringify(body) : undefined);
        });
    }

    /** A computer that joined on the clinic network. */
    function joinedComputer(name = 'Laptop') {
        const key = createDeviceKey();
        const { code } = server.issueJoinCode({ createdBy: null, deviceName: name });
        const joined = server.authStore!.redeemJoinCode(code.replace(/-/g, '').slice(0, 8), { deviceName: name, ip: '192.168.1.9' })!;
        const spki = crypto.createHash('sha256').update(Buffer.from(devicePublicKey(key), 'base64')).digest('hex');
        server.authStore!.registerDeviceKey(joined.device.id, spki);
        return { key, id: joined.device.id, headers: { [DEVICE_HEADER]: joined.token } };
    }

    const closed = (socket: tls.TLSSocket) => until(() => socket.destroyed, 'connection closed');

    /** True when the handshake failed, or the server cut the connection without being asked anything. */
    async function refused(privateKey: string | null, options: tls.ConnectionOptions = {}): Promise<boolean> {
        let socket: tls.TLSSocket;
        try {
            socket = await visit(privateKey, options);
        } catch {
            return true;
        }
        socket.resume();
        // One wait, not a loop of short timers, which stretch on a busy machine.
        await new Promise<void>((resolve) => {
            if (socket.destroyed) return resolve();
            const patience = setTimeout(resolve, 1000);
            socket.once('close', () => {
                clearTimeout(patience);
                resolve();
            });
        });
        return socket.destroyed;
    }

    it('stays off, with no keys and no connection, until it is turned on', async () => {
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(readRelayKeys(server.authStore!)).toBeNull();
        expect(readState(dataDir)).toBeNull();
        expect(relay.seen.users).toEqual([]);
    });

    it('connects under the clinic\'s name, and lets a joined computer sign in through it', async () => {
        const computer = joinedComputer();
        await turnItOn();

        expect(readState(dataDir)).toMatchObject({ on: true, name: `${relay.seen.label}.127.0.0.1` });
        expect(relay.seen.users).toEqual([readSettings(dataDir)!.installationId]);
        expect(audits).toEqual(['REMOTE_ACCESS_ON']);

        const socket = await visit(computer.key);
        expect(socket.getProtocol()).toBe('TLSv1.3');
        expect(socket.getPeerX509Certificate()!.raw).toEqual(new crypto.X509Certificate(readRelayKeys(server.authStore!)!.tls.cert).raw);
        const hello = await send(socket, 'GET', '/api/server/hello');
        expect(hello.status).toBe(200);
        const signedIn = await send(socket, 'POST', '/api/auth/login', { username: 'admin', password: PASSWORD }, computer.headers);
        expect(signedIn.status).toBe(200);
        expect(database.prepare('SELECT ip FROM server_sessions').get()).toEqual({ ip: 'relay:198.51.100.7' });
    });

    it('takes a device credential only from the computer whose key the connection proved', async () => {
        const mine = joinedComputer('Mine');
        const other = joinedComputer('Other');
        await turnItOn();

        const socket = await visit(mine.key);
        const res = await send(socket, 'POST', '/api/auth/login', { username: 'admin', password: PASSWORD }, other.headers);
        expect(res).toEqual({ status: 401, body: { error: 'DEVICE_NOT_JOINED' } });
    });

    it('hears nothing from a stranger, a computer with no certificate or an older TLS', async () => {
        const computer = joinedComputer();
        await turnItOn();

        // A joined computer is kept, so the others are not cut for some other reason.
        expect(await refused(computer.key)).toBe(false);
        expect(await refused(createDeviceKey())).toBe(true);
        expect(await refused(null)).toBe(true);
        expect(await refused(computer.key, { maxVersion: 'TLSv1.2' })).toBe(true);
    }, 20_000);

    it('admits a join link\'s one-time key to join, and then only the computer\'s own', async () => {
        await turnItOn();
        const state = readState(dataDir)!;
        const issued = issueJoinLink(server.authStore!, { host: state.name!, certificate: readRelayKeys(server.authStore!)!.tls.cert },
            { createdBy: null, deviceName: 'Dr Rao' });
        const oneTime = deviceKeyFromScalar(parseJoinLink(issued.link)!.oneTimeKey);
        const own = createDeviceKey();

        const first = await visit(oneTime);
        expect((await send(first, 'POST', '/api/auth/login', { username: 'admin', password: PASSWORD })).status).toBe(401);
        const joined = await send(first, 'POST', '/api/devices/join', { link: true, publicKey: devicePublicKey(own) });
        expect(joined.status).toBe(200);
        // The same connection cannot go on with the new credential: it proved another key.
        expect((await send(first, 'POST', '/api/auth/login', { username: 'admin', password: PASSWORD },
            { [DEVICE_HEADER]: joined.body.deviceToken })).status).toBe(401);
        await closed(first);
        expect(await refused(oneTime)).toBe(true);

        const second = await visit(own);
        const signedIn = await send(second, 'POST', '/api/auth/login', { username: 'admin', password: PASSWORD },
            { [DEVICE_HEADER]: joined.body.deviceToken });
        expect(signedIn.status).toBe(200);
    });

    it('cuts a removed computer off', async () => {
        const computer = joinedComputer();
        await turnItOn();
        const socket = await visit(computer.key);
        expect((await send(socket, 'GET', '/api/server/hello')).status).toBe(200);

        server.authStore!.revokeDevice(computer.id, null);

        expect((await send(socket, 'GET', '/api/server/hello')).status).toBe(401);
        await closed(socket);
        expect(await refused(computer.key)).toBe(true);
    });

    it('closes every connection when turned off', async () => {
        const computer = joinedComputer();
        await turnItOn();
        const socket = await visit(computer.key);
        socket.resume();

        turnOff(dataDir, 'ravi on clinic-pc');

        await closed(socket);
        await until(() => readState(dataDir)?.state === 'off', 'off');
        expect(audits).toEqual(['REMOTE_ACCESS_ON', 'REMOTE_ACCESS_OFF']);
        expect(details[1]).toBe('Remote access turned off by ravi on clinic-pc');
    });

    it('reconnects by itself', async () => {
        await turnItOn();
        relay.dropClinic();
        await until(() => relay.seen.users.length === 2, 'second connection');
        await connected();
    });

    it('says why the relay refused the clinic', async () => {
        relay.seen.refuse = 'not-approved';
        turnOn(dataDir, relay.address);
        await until(() => readState(dataDir)?.state === 'refused', 'refused');
        expect(readState(dataDir)!.reason).toContain('approved');
        expect(readState(dataDir)!.name).toMatch(/^[a-z2-7]{26}\./);
    });

    it('does not talk to a relay with another host key', async () => {
        turnOn(dataDir, relay.address.replace(/#.*/, `#${'A'.repeat(43)}`));
        await until(() => readState(dataDir)?.state === 'unreachable', 'unreachable');
        expect(readState(dataDir)!.reason).toContain('host key');
        expect(relay.seen.users).toEqual([]);
    });
});
