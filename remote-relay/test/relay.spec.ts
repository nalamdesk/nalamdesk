// The relay between a stand-in connector (an SSH client) and visitors, with a
// real TLS server as the clinic, as docs/architecture/remote-access-relay.md
// describes.

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import * as tls from 'node:tls';
import ssh2 from 'ssh2';
import type { Client, ClientChannel } from 'ssh2';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { addressKey } from '../src/address.js';
import { base32, clinicLabel, ed25519FromBlob, hostKeyFingerprint } from '../src/names.js';
import { approvedFromFile, Bindings, openToAll } from '../src/registry.js';
import { createRelay, type Limits, type Relay, type RelayOptions } from '../src/relay.js';

const DOMAIN = 'relay.test';
const ID_A = 'a'.repeat(32);
const ID_B = 'b'.repeat(32);
const ZERO_KEY_LABEL = 'apzciwcpc6psq4a2jdvqoex4oa';

let dir: string;
let cert: Buffer;
let clinicServer: tls.Server;
let clinicPort: number;
let hostKey: string;
const cleanups: (() => unknown)[] = [];

interface Keys {
    privateKey: string;
    blob: Buffer;
    label: string;
}

function newKeys(): Keys {
    const pair = ssh2.utils.generateKeyPairSync('ed25519');
    const parsed = ssh2.utils.parseKey(pair.private);
    if (parsed instanceof Error || Array.isArray(parsed)) throw new Error('unreadable key');
    const blob = parsed.getPublicSSH();
    return { privateKey: pair.private, blob, label: clinicLabel(ed25519FromBlob(blob)!) };
}

beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-'));
    execFileSync('openssl', [
        'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2',
        '-subj', '/CN=clinic', '-addext', `subjectAltName=DNS:*.${DOMAIN}`,
        '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem')
    ], { stdio: 'ignore' });
    cert = fs.readFileSync(path.join(dir, 'cert.pem'));
    // The stand-in clinic echoes what it is sent.
    clinicServer = tls.createServer({ key: fs.readFileSync(path.join(dir, 'key.pem')), cert }, (socket) => {
        socket.on('error', () => undefined);
        socket.pipe(socket);
    });
    await new Promise<void>((resolve) => clinicServer.listen(0, '127.0.0.1', resolve));
    clinicPort = (clinicServer.address() as net.AddressInfo).port;
    hostKey = ssh2.utils.generateKeyPairSync('ed25519').private;
});

afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

afterAll(() => {
    clinicServer.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

async function startRelay(options: Partial<RelayOptions> = {}): Promise<{ relay: Relay; port: number }> {
    const relay = createRelay({ domain: DOMAIN, hostKey, approval: openToAll, bindings: new Bindings(null), ...options });
    const port = await relay.listen(0, '127.0.0.1');
    cleanups.push(() => relay.close());
    return { relay, port };
}

/** An authenticated connector that has not asked to forward yet. */
async function login(port: number, keys: Keys, username = ID_A, onChannel?: (channel: ClientChannel) => void): Promise<Client> {
    const client = new ssh2.Client();
    cleanups.push(() => client.end());
    client.on('error', () => undefined);
    client.on('tcp connection', (_details, accept) => {
        const channel = accept();
        channel.on('error', () => undefined);
        if (onChannel) return onChannel(channel);
        const clinic = net.connect(clinicPort, '127.0.0.1');
        clinic.on('error', () => channel.close());
        channel.on('close', () => clinic.destroy());
        channel.pipe(clinic).pipe(channel);
    });
    const ready = once(client, 'ready');
    client.connect({ host: '127.0.0.1', port, username, privateKey: keys.privateKey });
    await ready;
    return client;
}

const forward = (client: Client, label: string, port = 443): Promise<boolean> =>
    new Promise((resolve) => client.forwardIn(label, port, (error) => resolve(!error)));

async function connectClinic(port: number, keys: Keys, username = ID_A, onChannel?: (channel: ClientChannel) => void): Promise<Client> {
    const client = await login(port, keys, username, onChannel);
    expect(await forward(client, keys.label)).toBe(true);
    return client;
}

const status = (client: Client): Promise<string> =>
    new Promise((resolve, reject) => {
        client.exec('status', (error, stream) => {
            if (error) return reject(error);
            let out = '';
            stream.on('data', (chunk: Buffer) => (out += chunk.toString()));
            stream.on('close', () => resolve(out.trim()));
        });
    });

function visit(port: number, servername: string | undefined): Promise<tls.TLSSocket> {
    return new Promise((resolve, reject) => {
        const socket = tls.connect({ host: '127.0.0.1', port, servername, ca: cert, checkServerIdentity: () => undefined });
        cleanups.push(() => socket.destroy());
        socket.once('secureConnect', () => resolve(socket));
        socket.once('error', reject);
        socket.once('close', () => reject(new Error('closed')));
    });
}

async function echo(socket: tls.TLSSocket, data: Buffer): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let length = 0;
    const all = new Promise<Buffer>((resolve, reject) => {
        socket.on('data', (chunk: Buffer) => {
            chunks.push(chunk);
            length += chunk.length;
            if (length >= data.length) resolve(Buffer.concat(chunks));
        });
        socket.once('close', () => reject(new Error(`closed after ${length} of ${data.length} bytes`)));
    });
    socket.write(data);
    return all;
}

/** Resolves with everything the relay sent before it closed the connection. */
function sendRaw(port: number, data: Buffer | null): Promise<Buffer> {
    return new Promise((resolve) => {
        const socket = net.connect(port, '127.0.0.1', () => data && socket.write(data));
        cleanups.push(() => socket.destroy());
        const chunks: Buffer[] = [];
        socket.on('data', (chunk: Buffer) => chunks.push(chunk));
        socket.on('error', () => undefined);
        socket.on('close', () => resolve(Buffer.concat(chunks)));
    });
}

async function until(what: () => boolean, ms = 5000): Promise<void> {
    const end = Date.now() + ms;
    while (!what()) {
        if (Date.now() > end) throw new Error('timed out');
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
}

function clientHello(servername: string): Promise<Buffer> {
    return new Promise((resolve) => {
        const server = net.createServer((socket) => {
            socket.once('data', (data) => {
                socket.destroy();
                server.close();
                resolve(data);
            });
        });
        server.listen(0, '127.0.0.1', () => {
            const client = tls.connect({ host: '127.0.0.1', port: (server.address() as net.AddressInfo).port, servername });
            client.on('error', () => undefined);
        });
    });
}

const closed = (socket: net.Socket): Promise<unknown> => (socket.closed ? Promise.resolve() : once(socket, 'close'));

describe('names', () => {
    it('are RFC 4648 base32 in lower case without padding', () => {
        expect(base32(Buffer.from('foobar'))).toBe('mzxw6ytboi');
        expect(base32(Buffer.from('f'))).toBe('my');
    });

    it('follow from the SSH key alone', () => {
        // A fixed value, so the connector and the relay cannot drift apart unnoticed.
        expect(clinicLabel(Buffer.alloc(32))).toBe(ZERO_KEY_LABEL);
        const keys = newKeys();
        expect(clinicLabel(ed25519FromBlob(keys.blob)!)).toBe(keys.label);
        expect(ed25519FromBlob(keys.blob.subarray(1))).toBeNull();
        expect(hostKeyFingerprint(keys.blob)).toMatch(/^[\w-]{43}$/);
    });

    it('limit an IPv6 address by its /64 and an IPv4 address by itself', () => {
        expect(addressKey('2001:db8:1:2:aaaa::1')).toBe(addressKey('2001:DB8:1:2::9'));
        expect(addressKey('2001:db8:1:3::1')).not.toBe(addressKey('2001:db8:1:2::1'));
        expect(addressKey('::ffff:203.0.113.7')).toBe('203.0.113.7');
    });
});

describe('a visitor', () => {
    it('speaks TLS with the clinic it names, through the relay', async () => {
        const { relay, port } = await startRelay();
        const keys = newKeys();
        await connectClinic(port, keys);
        const socket = await visit(port, `${keys.label}.${DOMAIN}`);
        expect(socket.getPeerCertificate().raw.length).toBeGreaterThan(0);
        const data = randomBytes(8 * 1024 * 1024);
        expect((await echo(socket, data)).equals(data)).toBe(true);
        socket.destroy();
        await until(() => relay.stats().visitors === 0);
    });

    it('reaches only the clinic whose name it sends', async () => {
        const { port } = await startRelay();
        const first = newKeys();
        const second = newKeys();
        const reached: string[] = [];
        await connectClinic(port, first, ID_A, (channel) => { reached.push('first'); channel.close(); });
        await connectClinic(port, second, ID_B, (channel) => { reached.push('second'); channel.close(); });
        await expect(visit(port, `${second.label}.${DOMAIN}`)).rejects.toThrow();
        expect(reached).toEqual(['second']);
    });

    it('is closed without a reply when no connected clinic has the name', async () => {
        const { port } = await startRelay();
        const keys = newKeys();
        const reached: unknown[] = [];
        await connectClinic(port, keys, ID_A, (channel) => reached.push(channel));
        for (const name of [`${newKeys().label}.${DOMAIN}`, `${keys.label}.other.test`, `x.${keys.label}.${DOMAIN}`, DOMAIN, undefined]) {
            await expect(visit(port, name)).rejects.toThrow();
        }
        expect(reached).toEqual([]);
    });

    it('accepts the name in capitals', async () => {
        const { port } = await startRelay();
        const keys = newKeys();
        await connectClinic(port, keys);
        const socket = await visit(port, `${keys.label}.${DOMAIN}`.toUpperCase());
        expect((await echo(socket, Buffer.from('hello'))).toString()).toBe('hello');
    });
});

describe('a connector', () => {
    it('may forward only its own name, on port 443', async () => {
        const { relay, port } = await startRelay();
        const keys = newKeys();
        const client = await login(port, keys);
        expect(await forward(client, newKeys().label)).toBe(false);
        expect(await forward(client, `${keys.label}.${DOMAIN}`)).toBe(false);
        expect(await forward(client, keys.label, 80)).toBe(false);
        expect(relay.stats().clinics).toBe(0);
        expect(await forward(client, keys.label)).toBe(true);
    });

    it('needs an installation ID as its user name and an Ed25519 key', async () => {
        const { port } = await startRelay();
        const keys = newKeys();
        await expect(login(port, keys, 'root')).rejects.toThrow();
        await expect(login(port, keys, ID_A.toUpperCase())).rejects.toThrow();
        const rsa = ssh2.utils.generateKeyPairSync('rsa', { bits: 2048 }).private;
        await expect(login(port, { ...keys, privateKey: rsa })).rejects.toThrow();
    });

    it('gets no shell, other command or outgoing connection', async () => {
        const { port } = await startRelay();
        const client = await login(port, newKeys());
        await expect(new Promise((resolve, reject) => client.shell((error, stream) => (error ? reject(error) : resolve(stream))))).rejects.toThrow();
        await expect(new Promise((resolve, reject) => client.exec('id', (error, stream) => (error ? reject(error) : resolve(stream))))).rejects.toThrow();
        await expect(new Promise((resolve, reject) =>
            client.forwardOut('127.0.0.1', 1, '127.0.0.1', clinicPort, (error, stream) => (error ? reject(error) : resolve(stream))))).rejects.toThrow();
        expect(await status(client)).toBe('ok');
    });

    it('is told it is not approved, and is served once the operator lists it', async () => {
        const file = path.join(dir, 'approved');
        fs.writeFileSync(file, '# clinics\n');
        const { relay, port } = await startRelay({ approval: approvedFromFile(file), limits: { approvalCheckMs: 100 } });
        const keys = newKeys();
        const client = await login(port, keys);
        expect(await forward(client, keys.label)).toBe(false);
        expect(await status(client)).toBe('not-approved');

        fs.writeFileSync(file, `${keys.label}  # Town clinic\n`);
        expect(await forward(client, keys.label)).toBe(true);
        expect(await status(client)).toBe('ok');

        const gone = once(client, 'close');
        fs.writeFileSync(file, '');
        await gone;
        expect(relay.stats().clinics).toBe(0);
    });

    it('replaces its own old connection', async () => {
        const { relay, port } = await startRelay();
        const keys = newKeys();
        const old = await connectClinic(port, keys);
        const gone = once(old, 'close');
        await connectClinic(port, keys);
        await gone;
        expect(relay.stats().clinics).toBe(1);
        const socket = await visit(port, `${keys.label}.${DOMAIN}`);
        expect((await echo(socket, Buffer.from('again'))).toString()).toBe('again');
    });

    it('cannot take a name over from another installation, also after a restart, unless a move is confirmed', async () => {
        const file = path.join(dir, `bindings-${randomBytes(4).toString('hex')}.json`);
        const keys = newKeys();
        const first = await startRelay({ bindings: new Bindings(file) });
        const original = await connectClinic(first.port, keys, ID_A);

        const copy = await login(first.port, keys, ID_B);
        expect(await forward(copy, keys.label)).toBe(false);
        expect(await status(copy)).toBe('other-installation');
        original.end();
        await until(() => first.relay.stats().clinics === 0);
        expect(await forward(copy, keys.label)).toBe(false);

        const second = await startRelay({ bindings: new Bindings(file) });
        const stillCopy = await login(second.port, keys, ID_B);
        expect(await forward(stillCopy, keys.label)).toBe(false);

        const old = await connectClinic(second.port, keys, ID_A);
        const gone = once(old, 'close');
        await connectClinic(second.port, keys, `${ID_B}+move`);
        await gone;
        const back = await login(second.port, keys, ID_A);
        expect(await forward(back, keys.label)).toBe(false);
        expect(await status(back)).toBe('other-installation');
        await connectClinic(second.port, keys, ID_B);
    });

    it('has its name remembered for a bounded time, among a bounded number', () => {
        const file = path.join(dir, `bounded-${randomBytes(4).toString('hex')}.json`);
        const day = 24 * 60 * 60_000;
        let now = Date.UTC(2027, 0, 1);
        const bindings = new Bindings(file, () => now, 2);
        bindings.hold('one', ID_A);
        now += day;
        bindings.hold('two', ID_A);
        now += day;
        bindings.hold('one', ID_A);
        bindings.hold('three', ID_A);
        // `two` was seen least recently, so it made room.
        expect(bindings.mayHold('two', ID_B)).toBe(true);
        expect(bindings.mayHold('one', ID_B)).toBe(false);

        now += 181 * day;
        expect(bindings.mayHold('one', ID_B)).toBe(true);
        expect(new Bindings(file, () => now, 2).mayHold('three', ID_B)).toBe(true);
    });

    it('stops the relay rather than forgetting who holds the names', () => {
        const file = path.join(dir, 'damaged.json');
        fs.writeFileSync(file, '{"half');
        expect(() => new Bindings(file)).toThrow();
    });
});

describe('limits', () => {
    it('close a connection that is neither protocol, or says nothing', async () => {
        const { port } = await startRelay({ limits: { handshakeMs: 200 } });
        expect((await sendRaw(port, Buffer.from('GET / HTTP/1.1\r\n\r\n'))).length).toBe(0);
        expect((await sendRaw(port, null)).length).toBe(0);
        expect((await sendRaw(port, Buffer.from('SS'))).length).toBe(0);
        expect((await sendRaw(port, Buffer.from([0x16, 3, 1]))).length).toBe(0);
    });

    it('close an SSH connection that does not authenticate in time', async () => {
        const { port } = await startRelay({ limits: { handshakeMs: 300 } });
        const reply = await sendRaw(port, Buffer.from('SSH-2.0-slow\r\n'));
        expect(reply.subarray(0, 4).toString()).toBe('SSH-');
    });

    it('survive random bytes', async () => {
        const { relay, port } = await startRelay({ limits: { handshakeMs: 200, unauthenticatedPerAddress: 64, connectorsPerAddress: 64 } });
        const heads = [Buffer.alloc(0), Buffer.from([0x16, 3, 1, 0, 200, 1]), Buffer.from('SSH-'), Buffer.from('SSH-2.0-x\r\n')];
        for (let round = 0; round < 5; round++) {
            await Promise.all(Array.from({ length: 24 }, (_, i) => sendRaw(port, Buffer.concat([heads[i % heads.length]!, randomBytes(1 + i * 40)]))));
        }
        const keys = newKeys();
        await connectClinic(port, keys);
        await visit(port, `${keys.label}.${DOMAIN}`);
        expect(relay.stats().clinics).toBe(1);
    });

    it('hold back one address with too many connections that have not said who they are', async () => {
        const { port } = await startRelay({ limits: { unauthenticatedPerAddress: 2 } });
        const idle = [net.connect(port, '127.0.0.1'), net.connect(port, '127.0.0.1')];
        cleanups.push(() => idle.forEach((socket) => socket.destroy()));
        await Promise.all(idle.map((socket) => once(socket, 'connect')));
        const third = net.connect(port, '127.0.0.1');
        cleanups.push(() => third.destroy());
        third.on('error', () => undefined);
        await closed(third);
        expect(idle.every((socket) => !socket.destroyed)).toBe(true);
    });

    it('make room for a newcomer by closing the longest silent connection', async () => {
        const { port } = await startRelay({ limits: { unauthenticated: 2 } });
        const open = async () => {
            const socket = net.connect(port, '127.0.0.1');
            cleanups.push(() => socket.destroy());
            socket.on('error', () => undefined);
            await once(socket, 'connect');
            return socket;
        };
        const first = await open();
        const second = await open();
        const firstClosed = closed(first);
        const keys = newKeys();
        await connectClinic(port, keys);
        await firstClosed;
        expect(second.destroyed).toBe(false);
    });

    it('cut a visitor that keeps its side open after the clinic closed', async () => {
        const { relay, port } = await startRelay({ limits: { lingerMs: 100 } });
        const keys = newKeys();
        await connectClinic(port, keys, ID_A, (channel) => channel.once('data', () => channel.close()));
        const socket = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true });
        cleanups.push(() => socket.destroy());
        socket.on('error', () => undefined);
        const ended = once(socket, 'end');
        socket.resume();
        socket.write(await clientHello(`${keys.label}.${DOMAIN}`));
        await ended;
        // The relay's own side is gone once this side's writes start failing.
        // Not `closed`: the error that precedes the close is what is expected.
        const gone = new Promise((resolve) => socket.once('close', resolve));
        const poke = setInterval(() => socket.write('x'), 100);
        cleanups.push(() => clearInterval(poke));
        await gone;
        clearInterval(poke);
        expect(relay.stats().visitors).toBe(0);
    });

    it('keep the last approved list while the file cannot be read', async () => {
        const file = path.join(dir, `approved-${randomBytes(4).toString('hex')}`);
        const failures: string[] = [];
        const approval = approvedFromFile(file, (message) => failures.push(message));
        expect(approval.approved('town')).toBe(false);
        fs.writeFileSync(file, 'town\n');
        expect(approval.approved('town')).toBe(true);
        fs.renameSync(file, `${file}.old`);
        expect(approval.approved('town')).toBe(true);
        expect(approval.approved('town')).toBe(true);
        expect(failures).toHaveLength(2);
        fs.writeFileSync(file, '');
        expect(approval.approved('town')).toBe(false);
    });

    it('count connectors from one address', async () => {
        const { port } = await startRelay({ limits: { connectorsPerAddress: 1 } });
        const first = await login(port, newKeys());
        await expect(login(port, newKeys())).rejects.toThrow();
        const gone = once(first, 'close');
        first.end();
        await gone;
        await new Promise((resolve) => setTimeout(resolve, 50));
        await login(port, newKeys());
    });

    it('count visitors per clinic and give the place back', async () => {
        const { relay, port } = await startRelay({ limits: { visitorsPerClinic: 2 } });
        const keys = newKeys();
        await connectClinic(port, keys);
        const name = `${keys.label}.${DOMAIN}`;
        const first = await visit(port, name);
        await visit(port, name);
        await expect(visit(port, name)).rejects.toThrow();
        first.destroy();
        await until(() => relay.stats().visitors === 1);
        await visit(port, name);
    });

    it('count visitors per address', async () => {
        const { port } = await startRelay({ limits: { visitorsPerAddress: 1 } });
        const keys = newKeys();
        await connectClinic(port, keys);
        await visit(port, `${keys.label}.${DOMAIN}`);
        await expect(visit(port, `${keys.label}.${DOMAIN}`)).rejects.toThrow();
    });

    it('close a connection with no bytes either way', async () => {
        const { port } = await startRelay({ limits: { idleMs: 500 } });
        const keys = newKeys();
        await connectClinic(port, keys);
        const socket = await visit(port, `${keys.label}.${DOMAIN}`);
        socket.on('error', () => undefined);
        await closed(socket);
    });

    it('drop a clinic that answers neither opening nor closing a channel', async () => {
        const { relay, port } = await startRelay({ limits: { handshakeMs: 300, stallMs: 300 } });
        const keys = newKeys();
        const client = await login(port, keys);
        // Neither accepted nor refused.
        client.removeAllListeners('tcp connection');
        client.on('tcp connection', () => undefined);
        expect(await forward(client, keys.label)).toBe(true);
        const gone = once(client, 'close');
        await expect(visit(port, `${keys.label}.${DOMAIN}`)).rejects.toThrow();
        await gone;
        await until(() => relay.stats().visitors === 0);
        expect(relay.stats().clinics).toBe(0);
    });

    it('end the visitor when the clinic goes away', async () => {
        const { port } = await startRelay();
        const keys = newKeys();
        const client = await connectClinic(port, keys);
        const socket = await visit(port, `${keys.label}.${DOMAIN}`);
        socket.on('error', () => undefined);
        client.end();
        await closed(socket);
    });
});

describe('a side that stops reading', () => {
    const MB = 1024 * 1024;

    /** A clinic that pours bytes into every channel as fast as they are taken. */
    function pour(channel: ClientChannel): void {
        const chunk = Buffer.alloc(64 * 1024, 1);
        const write = () => {
            while (channel.writable && channel.write(chunk)) { /* until full */ }
        };
        channel.on('drain', write);
        channel.resume();
        channel.once('data', write);
    }

    /** A visitor that sends a ClientHello and then never reads. */
    async function deafVisitor(port: number, name: string): Promise<net.Socket> {
        const socket = net.connect(port, '127.0.0.1');
        cleanups.push(() => socket.destroy());
        socket.on('error', () => undefined);
        socket.pause();
        await once(socket, 'connect');
        const hello = await clientHello(name);
        socket.write(hello);
        return socket;
    }


    it('makes the relay hold only a few MiB for a visitor, then closes it', async () => {
        const { relay, port } = await startRelay({ limits: { stallMs: 1500 } });
        const keys = newKeys();
        await connectClinic(port, keys, ID_A, pour);
        await deafVisitor(port, `${keys.label}.${DOMAIN}`);
        await until(() => relay.stats().bufferedBytes > MB);
        let most = 0;
        await until(() => {
            most = Math.max(most, relay.stats().bufferedBytes);
            return relay.stats().visitors === 0;
        }, 10_000);
        expect(most).toBeLessThan(5 * MB);
        expect(relay.stats().bufferedBytes).toBeLessThan(MB);
        expect(relay.stats().clinics).toBe(1);
    });

    it('closes the fullest connections when all of them together hold too much', async () => {
        const events: string[] = [];
        const { relay, port } = await startRelay({ limits: { bufferedBytes: 5 * MB }, log: (event) => events.push(event) });
        const keys = newKeys();
        await connectClinic(port, keys, ID_A, pour);
        for (let i = 0; i < 8; i++) await deafVisitor(port, `${keys.label}.${DOMAIN}`);
        await until(() => events.includes('buffer-limit'), 10_000);
        await until(() => relay.stats().bufferedBytes <= 5 * MB, 10_000);
        expect(relay.stats().visitors).toBeGreaterThan(0);
        expect(relay.stats().clinics).toBe(1);
    });

    it('also bounds what a clinic that stops reading makes it hold', async () => {
        const { relay, port } = await startRelay({ limits: { stallMs: 1500 } });
        const keys = newKeys();
        await connectClinic(port, keys, ID_A, (channel) => channel.pause());
        const socket = net.connect(port, '127.0.0.1');
        cleanups.push(() => socket.destroy());
        socket.on('error', () => undefined);
        await once(socket, 'connect');
        socket.write(await clientHello(`${keys.label}.${DOMAIN}`));
        for (let i = 0; i < 512; i++) socket.write(Buffer.alloc(64 * 1024));
        let most = 0;
        await until(() => {
            most = Math.max(most, relay.stats().bufferedBytes);
            return socket.destroyed;
        }, 10_000);
        expect(most).toBeGreaterThan(MB);
        expect(most).toBeLessThan(5 * MB);
    });
});
