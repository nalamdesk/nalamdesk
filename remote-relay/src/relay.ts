// The relay: connectors arrive over SSH and visitors over TLS on one port. A
// visitor's bytes, ClientHello first, go unchanged down the SSH connection of
// the clinic it named. The relay holds no key that could open them.
// Protocol: docs/architecture/remote-access-relay.md.

import * as net from 'node:net';
import ssh2 from 'ssh2';
import type { AuthContext, Connection, ExecInfo, ServerChannel } from 'ssh2';
import { addressKey, Counter } from './address.js';
import { MAX_HELLO_BYTES, readClientHello } from './client-hello.js';
import { clinicLabel, ed25519FromBlob } from './names.js';
import { type Approval, Bindings } from './registry.js';

export interface Limits {
    visitorsPerClinic: number;
    visitorsPerAddress: number;
    connectorsPerAddress: number;
    connections: number;
    unauthenticated: number;
    unauthenticatedPerAddress: number;
    /** First bytes, the ClientHello and SSH authentication must each finish in this time. */
    handshakeMs: number;
    /** A visitor connection with no bytes either way is closed. */
    idleMs: number;
    /** So is one holding bytes that nobody takes. */
    stallMs: number;
    /** Bytes waiting in all connections together; past it the fullest close. */
    bufferedBytes: number;
    keepaliveMs: number;
    /** How often a connected clinic is checked against the approved list. */
    approvalCheckMs: number;
    /** How long a connection the relay has ended may go without progress before it is cut. */
    lingerMs: number;
}

export const DEFAULT_LIMITS: Limits = {
    visitorsPerClinic: 128,
    visitorsPerAddress: 64,
    connectorsPerAddress: 32,
    connections: 4096,
    unauthenticated: 64,
    unauthenticatedPerAddress: 8,
    handshakeMs: 10_000,
    idleMs: 10 * 60_000,
    stallMs: 60_000,
    bufferedBytes: 128 * 1024 * 1024,
    keepaliveMs: 30_000,
    approvalCheckMs: 10_000,
    lingerMs: 5_000
};

export interface RelayOptions {
    /** Clinics are `<label>.<domain>`. */
    domain: string;
    /** OpenSSH-format `ssh-ed25519` private key. */
    hostKey: string;
    approval: Approval;
    bindings: Bindings;
    limits?: Partial<Limits>;
    log?: (event: string, detail: Record<string, unknown>) => void;
}

export interface Relay {
    listen(port: number, host?: string): Promise<number>;
    close(): Promise<void>;
    /** Bytes waiting to be passed on, visitor connections and connected clinics. */
    stats(): { bufferedBytes: number; visitors: number; clinics: number };
}

interface Clinic {
    label: string;
    installationId: string;
    move: boolean;
    client: Connection;
    socket: net.Socket;
    streams: Set<Stream>;
    bytes: number;
    since: number;
}

interface Stream {
    socket: net.Socket;
    channel: ServerChannel | null;
    clinic: Clinic;
    moved: number;
    changedAt: number;
    /** The visitor side is gone; the clinic has not yet confirmed the channel closed. */
    closed: boolean;
    closedAt: number;
}

const MAX_AUTH_TRIES = 3;
/** How long an authenticated connection that may not forward stays, to ask why. */
const REFUSED_LINGER_MS = 30_000;
/** `status` is one short command at a time, so a connector needs no more sessions. */
const MAX_SESSIONS = 2;
const SWEEP_MS = 250;

const SSH_PREFIX = Buffer.from('SSH-');
const TLS_HANDSHAKE = 0x16;

export function createRelay(options: RelayOptions): Relay {
    const limits: Limits = { ...DEFAULT_LIMITS, ...options.limits };
    const domain = options.domain.toLowerCase().replace(/\.$/, '');
    const log = options.log ?? (() => undefined);

    /** Clinics forwarding now, by label. */
    const active = new Map<string, Clinic>();
    const sockets = new Set<net.Socket>();
    const streams = new Set<Stream>();
    const pending = new Counter();
    const visitorAddresses = new Counter();
    const connectorAddresses = new Counter();
    /** Connections that have not yet said who they are, oldest first. */
    const waiting = new Map<net.Socket, () => void>();
    let approvalCheckedAt = Date.now();

    // Connectors reach ssh2 through this map, which carries what the accepting socket knew.
    const incoming = new WeakMap<net.Socket, { done: () => void }>();

    const ssh = new ssh2.Server({
        hostKeys: [options.hostKey],
        keepaliveInterval: limits.keepaliveMs,
        keepaliveCountMax: 3
    }, (client) => {
        const socket = (client as unknown as { _sock: net.Socket })._sock;
        connector(client, socket, incoming.get(socket)?.done ?? (() => socket.destroy()));
    });

    function connector(client: Connection, socket: net.Socket, authenticated: () => void): void {
        let label = '';
        let installationId = '';
        let move = false;
        let tries = 0;
        let sessions = 0;
        let clinic: Clinic | null = null;
        let linger: NodeJS.Timeout | null = null;

        client.on('error', () => socket.destroy());
        client.on('authentication', (ctx: AuthContext) => {
            const refuse = () => {
                ctx.reject(['publickey']);
                if (++tries >= MAX_AUTH_TRIES) client.end();
            };
            // Clients first ask which methods exist; that is not a try.
            if (ctx.method === 'none') return ctx.reject(['publickey']);
            if (ctx.method !== 'publickey') return refuse();
            const user = /^([0-9a-f]{32})(\+move)?$/.exec(ctx.username);
            const raw = ed25519FromBlob(ctx.key.data);
            if (!user || !raw || ctx.key.algo !== 'ssh-ed25519') return refuse();
            if (!ctx.signature) return ctx.accept();
            const key = ssh2.utils.parseKey(`ssh-ed25519 ${ctx.key.data.toString('base64')}`);
            if (key instanceof Error || key.verify(ctx.blob!, ctx.signature, ctx.hashAlgo) !== true) return refuse();
            label = clinicLabel(raw);
            installationId = user[1]!;
            move = !!user[2];
            ctx.accept();
        });

        client.on('ready', () => {
            authenticated();
            // A refused clinic may ask why, then has no reason to stay.
            linger = setTimeout(() => hangUp(client, socket), REFUSED_LINGER_MS);

            client.on('request', (accept, reject, name, info) => {
                const forward = info as { bindAddr?: string; bindPort?: number };
                const own = forward.bindAddr?.toLowerCase() === label && forward.bindPort === 443;
                if (name === 'cancel-tcpip-forward' && own) {
                    if (clinic) drop(clinic);
                    clinic = null;
                    return accept?.();
                }
                if (name !== 'tcpip-forward' || !own || refusal() !== null) return reject?.();
                const previous = active.get(label);
                if (previous && previous.client !== client) {
                    drop(previous);
                    hangUp(previous.client, previous.socket);
                }
                if (!remember(label, installationId)) return reject?.();
                clinic ??= { label, installationId, move, client, socket, streams: new Set(), bytes: 0, since: Date.now() };
                active.set(label, clinic);
                if (linger) clearTimeout(linger);
                accept?.();
                log('clinic-connected', { label, moved: move });
            });

            client.on('session', (acceptSession, rejectSession) => {
                if (sessions >= MAX_SESSIONS) return rejectSession?.();
                const session = acceptSession();
                if (!session) return;
                sessions++;
                session.on('close', () => sessions--);
                // Anything but `exec` has no listener, so ssh2 refuses it.
                session.on('exec', (accept, reject, info: ExecInfo) => {
                    if (info.command !== 'status') return reject?.();
                    const stream = accept();
                    stream.on('error', () => undefined);
                    stream.resume();
                    stream.write(`${refusal() ?? 'ok'}\n`);
                    stream.exit(0);
                    stream.end();
                });
            });
        });

        client.on('close', () => {
            if (linger) clearTimeout(linger);
            if (clinic) drop(clinic);
        });

        /** Why this clinic may not forward, or null when it may. */
        function refusal(): 'not-approved' | 'other-installation' | null {
            if (!options.approval.approved(label)) return 'not-approved';
            // A move was confirmed by an admin on the new computer.
            if (!move && !options.bindings.mayHold(label, installationId)) return 'other-installation';
            return null;
        }
    }

    /**
     * For a connection already ended: lets what is waiting arrive, then cuts
     * it, because the other side may never close its own half.
     */
    function cutAfterEnd(socket: net.Socket): void {
        let sent = -1;
        const timer = setInterval(() => {
            const now = socket.bytesWritten - socket.writableLength;
            if (now === sent) socket.destroy();
            sent = now;
        }, limits.lingerMs);
        socket.once('close', () => clearInterval(timer));
    }

    /** Ends an SSH connection, and cuts it if the other side keeps it open. */
    function hangUp(client: Connection, socket: net.Socket): void {
        client.end();
        if (!socket.destroyed) cutAfterEnd(socket);
    }

    function remember(label: string, installationId: string): boolean {
        try {
            options.bindings.hold(label, installationId);
            return true;
        } catch (error) {
            log('bindings-not-saved', { message: (error as Error).message });
            return false;
        }
    }

    function drop(clinic: Clinic): void {
        if (active.get(clinic.label) !== clinic) return;
        active.delete(clinic.label);
        for (const stream of clinic.streams) closeStream(stream);
        log('clinic-disconnected', { label: clinic.label, bytes: clinic.bytes, seconds: Math.round((Date.now() - clinic.since) / 1000) });
    }

    /** Reads enough of a new connection to know which protocol it is, and whom a visitor wants. */
    function accept(socket: net.Socket): void {
        const ip = socket.remoteAddress ?? '';
        const address = addressKey(ip);
        sockets.add(socket);
        socket.on('error', () => socket.destroy());
        socket.on('close', () => sockets.delete(socket));
        socket.setNoDelay(true);

        if (!pending.take(address, limits.unauthenticatedPerAddress)) {
            socket.destroy();
            return;
        }
        const done = () => {
            if (!waiting.delete(socket)) return;
            pending.release(address);
            clearTimeout(deadline);
        };
        const deadline = setTimeout(() => socket.destroy(), limits.handshakeMs);
        socket.once('close', done);
        // When the places are full the longest silent one makes room, so that
        // holding them all does not shut out whoever comes next.
        if (waiting.size >= limits.unauthenticated) {
            const [oldest, forgetOldest] = waiting.entries().next().value!;
            forgetOldest();
            oldest.destroy();
        }
        waiting.set(socket, done);

        // Grown by doubling: joining every chunk again would cost a stranger
        // who sends one byte at a time very little and the relay a lot.
        let buffer = Buffer.alloc(0);
        let length = 0;
        const read = (chunk: Buffer) => {
            if (length + chunk.length > buffer.length) {
                const next = Buffer.allocUnsafe(Math.max(length + chunk.length, buffer.length * 2, 1024));
                buffer.copy(next, 0, 0, length);
                buffer = next;
            }
            chunk.copy(buffer, length);
            length += chunk.length;
            const data = buffer.subarray(0, length);
            const stop = () => {
                socket.removeListener('data', read);
                socket.pause();
            };
            if (data[0] === TLS_HANDSHAKE) {
                const hello = readClientHello(data);
                if (hello.status === 'incomplete') return;
                stop();
                done();
                if (hello.status === 'ok') visit(socket, data, hello.serverName, address, ip);
                else socket.destroy();
            } else if (data.subarray(0, SSH_PREFIX.length).equals(SSH_PREFIX.subarray(0, data.length))) {
                if (data.length < SSH_PREFIX.length) {
                    if (length > MAX_HELLO_BYTES) socket.destroy();
                    return;
                }
                stop();
                if (!connectorAddresses.take(address, limits.connectorsPerAddress)) {
                    socket.destroy();
                    return;
                }
                socket.once('close', () => connectorAddresses.release(address));
                socket.unshift(data);
                incoming.set(socket, { done });
                // ssh2 resumes the socket once it is listening; resuming here
                // would drop the bytes just put back.
                ssh.injectSocket(socket);
            } else {
                stop();
                socket.destroy();
            }
        };
        socket.on('data', read);
    }

    function visit(socket: net.Socket, hello: Buffer, serverName: string | null, address: string, ip: string): void {
        const label = serverName?.endsWith(`.${domain}`) ? serverName.slice(0, -(domain.length + 1)) : null;
        const clinic = label ? active.get(label) : undefined;
        if (!clinic || clinic.streams.size >= limits.visitorsPerClinic || !visitorAddresses.take(address, limits.visitorsPerAddress)) {
            socket.destroy();
            return;
        }
        const stream: Stream = { socket, channel: null, clinic, moved: 0, changedAt: Date.now(), closed: false, closedAt: 0 };
        streams.add(stream);
        clinic.streams.add(stream);
        socket.once('close', () => {
            visitorAddresses.release(address);
            closeStream(stream);
        });
        const opening = setTimeout(() => closeStream(stream), limits.handshakeMs);

        clinic.client.forwardOut(clinic.label, 443, ip, socket.remotePort ?? 0, (error, channel) => {
            clearTimeout(opening);
            if (error) {
                closeStream(stream);
                forget(stream);
                return;
            }
            stream.channel = channel;
            channel.on('error', () => closeStream(stream));
            // The clinic closed: deliver what is still waiting, then end.
            channel.on('close', () => {
                if (!socket.destroyed) {
                    socket.end();
                    cutAfterEnd(socket);
                }
                forget(stream);
            });
            if (stream.closed) {
                discard(channel);
                return;
            }
            channel.write(hello);
            // Not ending the channel with the socket: ssh2 would put off closing
            // it until a clinic that has stopped reading took the rest.
            socket.pipe(channel, { end: false });
            channel.pipe(socket);
            socket.resume();
        });
    }

    function discard(channel: ServerChannel): void {
        channel.close();
        // Throw away what was waiting, so that `close` can follow.
        channel.resume();
    }

    function forget(stream: Stream): void {
        streams.delete(stream);
        stream.clinic.streams.delete(stream);
    }

    /**
     * Closes the visitor side. The stream stays counted until the clinic confirms
     * its channel closed, as the channel may still hold bytes.
     */
    function closeStream(stream: Stream): void {
        if (stream.closed) return;
        stream.closed = true;
        stream.closedAt = Date.now();
        stream.clinic.bytes += stream.socket.bytesRead + stream.socket.bytesWritten;
        const { channel, socket } = stream;
        if (channel) {
            socket.unpipe(channel);
            channel.unpipe(socket);
            discard(channel);
        }
        socket.destroy();
    }

    const waitingIn = (stream: Stream): number =>
        stream.socket.writableLength + (stream.channel ? stream.channel.readableLength + stream.channel.writableLength : 0);

    function bufferedBytes(): number {
        let total = 0;
        for (const stream of streams) total += waitingIn(stream);
        for (const clinic of active.values()) total += clinic.socket.writableLength;
        return total;
    }

    function sweep(): void {
        const now = Date.now();
        if (now - approvalCheckedAt >= limits.approvalCheckMs) {
            approvalCheckedAt = now;
            for (const clinic of [...active.values()]) {
                if (!options.approval.approved(clinic.label)) disconnect(clinic);
                else remember(clinic.label, clinic.installationId);
            }
        }
        for (const stream of streams) {
            if (stream.closed) {
                // A clinic that answers neither opening nor closing a channel is stuck.
                if (now - stream.closedAt > limits.stallMs) disconnect(stream.clinic);
                continue;
            }
            const moved = stream.socket.bytesRead + stream.socket.bytesWritten - stream.socket.writableLength;
            if (moved !== stream.moved) {
                stream.moved = moved;
                stream.changedAt = now;
            } else if (now - stream.changedAt > (waitingIn(stream) ? limits.stallMs : limits.idleMs)) {
                closeStream(stream);
            }
        }
        let total = bufferedBytes();
        if (total <= limits.bufferedBytes) return;
        // A connector that stops reading keeps every byte sent to it.
        for (const clinic of [...active.values()]) {
            if (clinic.socket.writableLength > limits.bufferedBytes / 2) {
                total -= clinic.socket.writableLength;
                disconnect(clinic);
            }
        }
        const fullest = [...streams].filter((stream) => !stream.closed).sort((a, b) => waitingIn(b) - waitingIn(a));
        for (const stream of fullest) {
            if (total <= limits.bufferedBytes) break;
            total -= waitingIn(stream);
            log('buffer-limit', { label: stream.clinic.label });
            closeStream(stream);
        }
    }

    /** Ends a clinic's connection at once, with everything waiting in it. */
    function disconnect(clinic: Clinic): void {
        drop(clinic);
        clinic.socket.destroy();
    }

    const server = net.createServer(accept);
    server.maxConnections = limits.connections;
    let sweeper: NodeJS.Timeout | null = null;

    return {
        listen(port, host) {
            return new Promise((resolve, reject) => {
                server.once('error', reject);
                server.listen(port, host, () => {
                    server.removeListener('error', reject);
                    server.on('error', (error) => log('server-error', { message: error.message }));
                    sweeper = setInterval(sweep, SWEEP_MS);
                    resolve((server.address() as net.AddressInfo).port);
                });
            });
        },
        close() {
            if (sweeper) clearInterval(sweeper);
            for (const socket of sockets) socket.destroy();
            return new Promise((resolve) => server.close(() => resolve()));
        },
        stats: () => ({ bufferedBytes: bufferedBytes(), visitors: streams.size, clinics: active.size })
    };
}
