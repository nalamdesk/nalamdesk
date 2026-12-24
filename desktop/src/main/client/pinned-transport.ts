// HTTPS to a NalamDesk Server from the app in client mode (#194). Runs in
// the main process so the renderer never holds the computer's device
// credential, and so a self-signed server certificate can be pinned: the
// join code carries the start of its fingerprint, the join stores the whole
// certificate, and every later connection must present its public key, so the
// server can renew the certificate. Servers with an operator certificate are
// verified against the system CAs.

import type * as http from 'node:http';
import * as https from 'node:https';
import * as tls from 'node:tls';
import * as net from 'node:net';
import * as crypto from 'node:crypto';
import * as os from 'node:os';
import type { Duplex } from 'node:stream';
import { DEVICE_HEADER } from '../../shared/protocol';
import type { ServerTransport, TransportRequest, TransportResponse } from '../../shared/server-client';
import { generateSelfSignedCertificate } from '../../server/tls';

export interface PinnedTransportOptions {
    /** https://host[:port] */
    serverUrl: string;
    /** PEM of a pinned self-signed certificate; absent means system CAs. */
    pinnedCert?: string | null;
    /** The computer's device credential, added to every request. */
    deviceToken?: string | null;
    timeoutMs?: number;
    /** The second way to the same server, from outside the clinic's network. */
    relay?: RelayRoute | null;
    /** This computer's private key (PEM), which it proves over the relay. */
    deviceKey?: string | null;
}

export interface RelayRoute {
    /** The clinic's name at the relay, with the port when it is not 443. */
    host: string;
    /** SHA-256 of the key the server uses through the relay, lower-case hex. */
    serverKey: string;
}

/** How long the clinic address may take to answer before the relay is tried. */
const LAN_TIMEOUT_MS = 2500;
/** While using the relay, how often the clinic address is tried again, aside from the requests. */
const LAN_RETRY_MS = 30_000;
/** A relay connection left unused this long is closed, well before the server would close it. */
const RELAY_IDLE_MS = 30_000;

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_BODY_BYTES = 20 * 1024 * 1024;

export function normalizeFingerprint(value: string | undefined | null): string {
    return String(value ?? '').replace(/:/g, '').toLowerCase();
}

/** Validates an address typed by a person: https only, no path or credentials. */
export function normalizeServerUrl(input: string): string | null {
    let raw = String(input ?? '').trim();
    if (!raw) return null;
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `https://${raw}`;
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        return null;
    }
    if (url.protocol !== 'https:' || url.username || url.password || !url.hostname) return null;
    if (url.pathname !== '/' && url.pathname !== '') return null;
    if (url.search || url.hash) return null;
    return `https://${url.host}`;
}

/** SHA-256 of a certificate's public key (its DER SubjectPublicKeyInfo), lower-case hex. */
export function publicKeyHash(certificate: string | Buffer): string {
    const spki = new crypto.X509Certificate(certificate).publicKey.export({ type: 'spki', format: 'der' });
    return crypto.createHash('sha256').update(spki).digest('hex');
}

/**
 * Opens TLS to a pinned server and hands the connection to the request only
 * after the server's key matched, so no part of a request can reach another
 * server. Neither the name nor the validity dates are checked: the key is the
 * server's identity, and the handshake proves the server holds it.
 */
class KeyPinnedAgent extends https.Agent {
    constructor(private readonly expected: string, private readonly timeoutMs: number) {
        super({ keepAlive: false, maxCachedSessions: 0 });
    }

    override createConnection(
        options: http.ClientRequestArgs,
        callback?: (error: Error | null, socket: Duplex) => void
    ): undefined {
        const host = String(options.host ?? options.hostname);
        const done = (error: Error | null, socket: tls.TLSSocket) => {
            socket.setTimeout(0);
            socket.removeAllListeners('timeout');
            socket.removeListener('error', failed);
            callback!(error, socket);
        };
        const socket = tls.connect({
            host,
            port: Number(options.port || 443),
            ...(net.isIP(host) ? {} : { servername: host }),
            // Reviewed (Sonar S4830, S5527): the check is the pinned key
            // below, made before anything is sent.
            rejectUnauthorized: false // NOSONAR
        });
        const failed = (error: Error) => done(error, socket);
        socket.once('error', failed);
        socket.setTimeout(this.timeoutMs, () => socket.destroy(new Error('TIMEOUT')));
        socket.once('secureConnect', () => {
            const peer = socket.getPeerCertificate(true);
            if (peer?.raw && publicKeyHash(peer.raw) === this.expected) {
                done(null, socket);
                return;
            }
            socket.destroy();
            done(new Error('CERTIFICATE_PIN_MISMATCH'), socket);
        });
        return undefined;
    }
}

/** A change means another network, where the clinic address may work again. */
function networkSignature(): string {
    return Object.values(os.networkInterfaces()).flat()
        .flatMap((net) => (net && !net.internal ? [`${net.address}/${net.netmask}`] : [])).sort().join();
}

interface Route {
    via: 'lan' | 'relay';
    options: tls.ConnectionOptions & { host: string; port: number };
    /** The pinned key; null verifies the certificate against system CAs. */
    key: string | null;
    timeoutMs: number;
}

/** Resolves with a connection only once the server at its far end passed the check. */
function connectRoute(route: Route): Promise<tls.TLSSocket> {
    return new Promise((resolve, reject) => {
        const socket = tls.connect({
            ...route.options,
            // Reviewed (Sonar S4830, S5527): a pinned key is checked below,
            // before anything is sent; without one, TLS verifies as usual.
            rejectUnauthorized: route.key === null // NOSONAR
        });
        const timer = setTimeout(() => socket.destroy(new Error('TIMEOUT')), route.timeoutMs);
        const failed = (error: Error) => {
            clearTimeout(timer);
            socket.destroy();
            reject(error);
        };
        socket.once('error', failed);
        socket.once('secureConnect', () => {
            const peer = socket.getPeerCertificate(true);
            if (route.key !== null && !(peer?.raw && publicKeyHash(peer.raw) === route.key)) {
                return failed(new Error('CERTIFICATE_PIN_MISMATCH'));
            }
            clearTimeout(timer);
            socket.removeListener('error', failed);
            resolve(socket);
        });
    });
}

/**
 * The clinic's own network first, the relay when that fails. A request is
 * given a connection only after the server proved its key, so nothing is ever
 * sent twice or to anyone else. Relay connections are kept for the next
 * request, because each new one costs several round trips over the internet.
 */
class RoutedAgent extends https.Agent {
    /** The clinic address failed on this network, so requests use the relay. */
    private away = false;
    private network = '';
    private probeAfter = 0;
    private probing = false;
    private readonly relayed = new WeakSet<Duplex>();

    constructor(private readonly lan: Route | null, private readonly relay: Route) {
        super({ keepAlive: true, maxCachedSessions: 0, maxFreeSockets: 4 });
    }

    /** Called before each request. No request waits for what it starts. */
    prepare(): void {
        const network = networkSignature();
        if (network !== this.network) {
            this.network = network;
            this.away = false;
            this.closeIdle();
        } else if (this.away && this.lan && !this.probing && Date.now() >= this.probeAfter) {
            void this.probe(this.lan);
        }
    }

    /** Returns to the clinic address once the server there has proved its key. */
    private async probe(lan: Route): Promise<void> {
        this.probing = true;
        try {
            (await connectRoute(lan)).destroy();
            this.away = false;
            this.closeIdle();
        } catch {
            // Still away from the clinic.
        } finally {
            this.probing = false;
            this.probeAfter = Date.now() + LAN_RETRY_MS;
        }
    }

    /** Drops the kept connections: after a change of route, or when one of them failed. */
    closeIdle(): void {
        for (const socket of Object.values(this.freeSockets).flatMap((sockets) => [...(sockets ?? [])])) socket.destroy();
    }

    /** Only a relay connection is kept, and only while the relay is the way in. */
    override keepSocketAlive(socket: Duplex): boolean {
        if (!this.relayed.has(socket) || (this.lan && !this.away)) return false;
        super.keepSocketAlive(socket);
        (socket as net.Socket).setTimeout(RELAY_IDLE_MS);
        return true;
    }

    override createConnection(
        _options: http.ClientRequestArgs,
        callback?: (error: Error | null, socket: Duplex) => void
    ): undefined {
        this.connect().then(
            (socket) => callback!(null, socket),
            (error: Error) => callback!(error, undefined as unknown as Duplex));
        return undefined;
    }

    private async connect(): Promise<tls.TLSSocket> {
        const routes = !this.lan ? [this.relay] : this.away ? [this.relay, this.lan] : [this.lan, this.relay];
        let first: unknown;
        for (const route of routes) {
            try {
                const socket = await connectRoute(route);
                if (route.via === 'relay') {
                    this.relayed.add(socket);
                    if (!this.away) this.probeAfter = Date.now() + LAN_RETRY_MS;
                }
                this.away = route.via === 'relay';
                return socket;
            } catch (error) {
                first ??= error;
            }
        }
        throw first;
    }
}

function routedAgent(options: PinnedTransportOptions, relay: RelayRoute, deviceKey: string, timeoutMs: number): RoutedAgent {
    const target = new URL(`https://${relay.host}`);
    const relayRoute: Route = {
        via: 'relay',
        options: {
            host: target.hostname,
            port: Number(target.port || 443),
            servername: target.hostname,
            minVersion: 'TLSv1.3',
            key: deviceKey,
            cert: generateSelfSignedCertificate({ hostnames: ['nalamdesk-computer'], key: deviceKey }).cert
        },
        key: relay.serverKey,
        timeoutMs
    };
    const base = new URL(options.serverUrl);
    // A computer that joined from outside knows no clinic address.
    if (base.host === target.host) return new RoutedAgent(null, relayRoute);
    const host = base.hostname.replace(/^\[|\]$/g, '');
    return new RoutedAgent({
        via: 'lan',
        options: { host, port: Number(base.port || 443), ...(net.isIP(host) ? {} : { servername: host }) },
        key: options.pinnedCert ? publicKeyHash(options.pinnedCert) : null,
        timeoutMs: LAN_TIMEOUT_MS
    }, relayRoute);
}

function flattenHeaders(headers: Record<string, string | string[] | undefined>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(headers)) {
        if (value !== undefined) out[key.toLowerCase()] = Array.isArray(value) ? value.join(', ') : value;
    }
    return out;
}

export function createPinnedTransport(options: PinnedTransportOptions): ServerTransport {
    const base = new URL(options.serverUrl);
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    let routed: RoutedAgent | null = null;
    const agentFor = () => {
        if (options.relay && options.deviceKey) {
            routed ??= routedAgent(options, options.relay, options.deviceKey, timeoutMs);
            routed.prepare();
            return routed;
        }
        return options.pinnedCert ? new KeyPinnedAgent(publicKeyHash(options.pinnedCert), timeoutMs) : false;
    };

    const open = (req: TransportRequest, onResponse: (res: import('node:http').IncomingMessage) => void, onError: (e: Error) => void) => {
        const headers: Record<string, string> = { ...req.headers };
        if (options.deviceToken) headers[DEVICE_HEADER] = options.deviceToken;
        if (req.body !== undefined) headers['content-length'] = String(Buffer.byteLength(req.body));
        const request = https.request({
            protocol: 'https:',
            hostname: base.hostname.replace(/^\[|\]$/g, ''),
            port: base.port || 443,
            method: req.method,
            path: req.path,
            headers,
            // Only relay connections are reused. Read the pin here, so a
            // damaged one fails the request rather than the app's start.
            agent: agentFor()
        }, onResponse);
        request.on('error', (error) => {
            // A kept connection can die without a word (sleep, a lost mobile
            // link), and the others with it. Nothing is sent again.
            if (request.reusedSocket) routed?.closeIdle();
            onError(error);
        });
        return request;
    };

    return {
        request(req) {
            return new Promise<TransportResponse>((resolve, reject) => {
                const request = open(req, (res) => {
                    const chunks: Buffer[] = [];
                    let size = 0;
                    res.on('data', (chunk: Buffer) => {
                        size += chunk.length;
                        if (size > MAX_BODY_BYTES) {
                            request.destroy(new Error('RESPONSE_TOO_LARGE'));
                            return;
                        }
                        chunks.push(chunk);
                    });
                    res.on('end', () => resolve({
                        status: res.statusCode ?? 0,
                        headers: flattenHeaders(res.headers),
                        body: Buffer.concat(chunks).toString('utf8')
                    }));
                    res.on('error', reject);
                }, reject);
                request.setTimeout(timeoutMs, () => request.destroy(new Error('TIMEOUT')));
                if (req.body !== undefined) request.write(req.body);
                request.end();
            });
        },

        stream(req, onChunk, signal) {
            return new Promise((resolve, reject) => {
                if (signal.aborted) {
                    resolve({ status: 0 });
                    return;
                }
                const request = open(req, (res) => {
                    const status = res.statusCode ?? 0;
                    res.setEncoding('utf8');
                    if (status !== 200) {
                        let body = '';
                        res.on('data', (chunk: string) => { body += chunk; });
                        res.on('end', () => resolve({ status, body }));
                        return;
                    }
                    // Heartbeats arrive every 25 s; silence for much longer
                    // means the connection is dead even if the socket is not.
                    request.setTimeout(75_000, () => request.destroy(new Error('STREAM_IDLE')));
                    res.on('data', (chunk: string) => onChunk(chunk));
                    res.on('end', () => resolve({ status }));
                    res.on('error', (e) => (signal.aborted ? resolve({ status }) : reject(e)));
                }, (e) => (signal.aborted ? resolve({ status: 0 }) : reject(e)));
                request.setTimeout(timeoutMs, () => request.destroy(new Error('TIMEOUT')));
                signal.addEventListener('abort', () => request.destroy(), { once: true });
                request.end();
            });
        }
    };
}

export interface PeerCertificate {
    pem: string;
    fingerprint256: string;
}

/**
 * Reads the server's certificate without trusting it, so the join can
 * compare it with the fingerprint in the code before sending anything.
 */
export function fetchPeerCertificate(serverUrl: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<PeerCertificate> {
    const url = new URL(serverUrl);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    return new Promise((resolve, reject) => {
        const socket = tls.connect({
            host,
            port: Number(url.port || 443),
            ...(net.isIP(host) ? {} : { servername: host }),
            // Read-only probe: nothing is sent on this socket. The certificate
            // is checked by fingerprint against the join code before any
            // request; later connections pin its public key.
            // Reviewed (Sonar S4830): an unknown self-signed certificate
            // cannot be read any other way.
            rejectUnauthorized: false // NOSONAR
        }, () => {
            const peer = socket.getPeerCertificate(true);
            socket.end();
            if (!peer?.raw) {
                reject(new Error('NO_CERTIFICATE'));
                return;
            }
            const pem = new crypto.X509Certificate(peer.raw).toString();
            resolve({ pem, fingerprint256: normalizeFingerprint(peer.fingerprint256) });
        });
        socket.setTimeout(timeoutMs, () => socket.destroy(new Error('TIMEOUT')));
        socket.on('error', reject);
    });
}
