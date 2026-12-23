// Strangers doing their worst while a clinic works through the same relay.

import { once } from 'node:events';
import * as net from 'node:net';
import { randomBytes } from 'node:crypto';
import * as tls from 'node:tls';
import { generateKeyPairSync } from 'node:crypto';
import ssh2 from 'ssh2';
import type { Client, ConnectConfig } from 'ssh2';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { clinicLabel, ed25519FromBlob } from '../src/names.js';
import { Bindings, openToAll } from '../src/registry.js';
import { createRelay, type Relay } from '../src/relay.js';

const DOMAIN = 'relay.test';
const ID = 'a'.repeat(32);
/** Every connection here comes from one address, so its own limits are lifted. */
const ROOMY = { visitorsPerAddress: 2000, connectorsPerAddress: 2000, unauthenticatedPerAddress: 2000, handshakeMs: 500 };

let hostKey: string;
let clinicServer: net.Server;
const cleanups: (() => unknown)[] = [];

interface Keys {
    privateKey: string;
    label: string;
}

function newKeys(): Keys {
    const pair = ssh2.utils.generateKeyPairSync('ed25519');
    const parsed = ssh2.utils.parseKey(pair.private);
    if (parsed instanceof Error || Array.isArray(parsed)) throw new Error('unreadable key');
    return { privateKey: pair.private, label: clinicLabel(ed25519FromBlob(parsed.getPublicSSH())!) };
}

beforeAll(async () => {
    hostKey = ssh2.utils.generateKeyPairSync('ed25519').private;
    // The stand-in clinic sends back what it gets; the relay only sees bytes.
    clinicServer = net.createServer((socket) => {
        socket.on('error', () => undefined);
        socket.pipe(socket);
    });
    await new Promise<void>((resolve) => clinicServer.listen(0, '127.0.0.1', resolve));
});

afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

afterAll(() => {
    clinicServer.close();
});

async function startRelay(): Promise<{ relay: Relay; port: number }> {
    const relay = createRelay({ domain: DOMAIN, hostKey, approval: openToAll, bindings: new Bindings(null), limits: ROOMY });
    const port = await relay.listen(0, '127.0.0.1');
    cleanups.push(() => relay.close());
    return { relay, port };
}

function connect(port: number, config: Partial<ConnectConfig>): Promise<Client> {
    const client = new ssh2.Client();
    cleanups.push(() => client.end());
    return new Promise((resolve, reject) => {
        client.on('error', reject);
        client.on('close', () => reject(new Error('closed')));
        client.once('ready', () => resolve(client));
        client.connect({ host: '127.0.0.1', port, username: ID, ...config });
    });
}

const forward = (client: Client, label: string): Promise<boolean> =>
    new Promise((resolve) => client.forwardIn(label, 443, (error) => resolve(!error)));

async function connectClinic(port: number, keys: Keys): Promise<Client> {
    const client = await connect(port, { privateKey: keys.privateKey });
    client.on('tcp connection', (_details, accept) => {
        const channel = accept();
        const clinic = net.connect((clinicServer.address() as net.AddressInfo).port, '127.0.0.1');
        clinic.on('error', () => channel.close());
        channel.on('error', () => undefined);
        channel.on('close', () => clinic.destroy());
        channel.pipe(clinic).pipe(channel);
    });
    expect(await forward(client, keys.label)).toBe(true);
    return client;
}

/** A visitor's first bytes, as a real TLS client writes them. */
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

/** Sends the bytes, then resolves once the connection is gone, cutting it after a moment. */
function throwAt(port: number, data: Buffer, holdMs: number): Promise<void> {
    return new Promise((resolve) => {
        const socket = net.connect(port, '127.0.0.1', () => socket.write(data));
        const cut = setTimeout(() => socket.destroy(), holdMs);
        socket.on('error', () => undefined);
        socket.resume();
        socket.on('close', () => {
            clearTimeout(cut);
            resolve();
        });
    });
}

/** The clinic still serves a visitor. */
async function stillServes(port: number, keys: Keys): Promise<void> {
    const hello = await clientHello(`${keys.label}.${DOMAIN}`);
    const socket = net.connect(port, '127.0.0.1');
    cleanups.push(() => socket.destroy());
    await once(socket, 'connect');
    const chunks: Buffer[] = [];
    const back = new Promise<void>((resolve, reject) => {
        socket.on('data', (chunk: Buffer) => {
            chunks.push(chunk);
            if (Buffer.concat(chunks).length >= hello.length) resolve();
        });
        socket.once('close', () => reject(new Error('closed')));
    });
    socket.write(hello);
    await back;
    expect(Buffer.concat(chunks).equals(hello)).toBe(true);
    socket.destroy();
}

async function until(what: () => boolean, ms = 10_000): Promise<void> {
    const end = Date.now() + ms;
    while (!what()) {
        if (Date.now() > end) throw new Error('timed out');
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
}

describe('abuse', () => {
    it('a flood of junk and half-finished visitors leaves nothing behind, and the clinic works', async () => {
        const { relay, port } = await startRelay();
        const keys = newKeys();
        await connectClinic(port, keys);
        const hello = await clientHello(`${keys.label}.${DOMAIN}`);
        const unknown = await clientHello(`${'z'.repeat(26)}.${DOMAIN}`);
        const kinds = [
            () => randomBytes(512),
            () => hello.subarray(0, 20),
            () => unknown,
            () => hello,
            () => Buffer.concat([Buffer.from('SSH-2.0-flood\r\n'), randomBytes(2000)]),
            () => Buffer.concat([Buffer.from([0x16, 3, 1, 0xff, 0xff]), randomBytes(3000)]),
            () => Buffer.from('GET / HTTP/1.1\r\n\r\n')
        ];

        const flood = Array.from({ length: 350 }, (_, i) => throwAt(port, kinds[i % kinds.length]!(), 100 + (i % 5) * 100));
        await stillServes(port, keys);
        await Promise.all(flood);

        await until(() => relay.stats().visitors === 0);
        expect(relay.stats()).toEqual({ bufferedBytes: 0, visitors: 0, clinics: 1 });
        await stillServes(port, keys);
    });

    it('repeated failed sign-ins get nowhere', async () => {
        const { relay, port } = await startRelay();
        const keys = newKeys();
        await connectClinic(port, keys);
        const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }) as string;

        const attempts = Array.from({ length: 60 }, (_, i) => connect(port, [
            { password: 'guess' },
            { privateKey: rsa },
            { privateKey: newKeys().privateKey, username: 'root' },
            { privateKey: newKeys().privateKey, username: 'x'.repeat(5000) }
        ][i % 4]!));

        for (const result of await Promise.allSettled(attempts)) expect(result.status).toBe('rejected');
        expect(relay.stats().clinics).toBe(1);
        await stillServes(port, keys);
    });

    it('a signed-in stranger gets nothing by asking over and over', async () => {
        const { relay, port } = await startRelay();
        const keys = newKeys();
        await connectClinic(port, keys);
        const own = newKeys();
        const stranger = await connect(port, { privateKey: own.privateKey });
        stranger.on('error', () => undefined);

        // Other clinics' names, over and over.
        const others = await Promise.all(Array.from({ length: 200 }, (_, i) => forward(stranger, i % 2 ? keys.label : `name${i}`)));
        expect(others.some(Boolean)).toBe(false);
        // A way out through the relay, many times at once.
        const tunnels = await Promise.allSettled(Array.from({ length: 50 }, () => new Promise((resolve, reject) =>
            stranger.forwardOut('127.0.0.1', 1, '169.254.169.254', 80, (error, stream) => (error ? reject(error) : resolve(stream))))));
        expect(tunnels.every((result) => result.status === 'rejected')).toBe(true);
        // Its own name, taken and dropped repeatedly, stays one clinic.
        for (let i = 0; i < 50; i++) {
            expect(await forward(stranger, own.label)).toBe(true);
            await new Promise<void>((resolve) => stranger.unforwardIn(own.label, 443, () => resolve()));
        }
        await until(() => relay.stats().clinics === 1);
        await stillServes(port, keys);
    });
});
