// Where a visitor's sealed connection ends: in this process, with the relay
// TLS key. A visitor proves the key of a joined computer, or of a waiting join
// link, before the server hears a byte of HTTP.

import * as crypto from 'node:crypto';
import { constants } from 'node:crypto';
import type { Duplex } from 'node:stream';
import * as tls from 'node:tls';
import { markRelayConnection } from '../client-origin';

export interface GateOptions {
    tls(): { cert: string; key: string };
    /** Whether a public key, by SHA-256, may connect now. */
    allowed(publicKeySha256: string): boolean;
    accept(socket: tls.TLSSocket): void;
    handshakeMs?: number;
    maxVisitors?: number;
}

/** The server does not rely on the relay to limit anything. */
const MAX_VISITORS = 128;

export class RelayGate {
    private readonly channels = new Set<Duplex>();
    private readonly admitted = new Map<tls.TLSSocket, { key: string; refused: boolean }>();

    constructor(private readonly options: GateOptions) { }

    admit(channel: Duplex, originator: string): void {
        channel.on('error', () => undefined);
        if (this.channels.size >= (this.options.maxVisitors ?? MAX_VISITORS)) {
            channel.destroy();
            return;
        }
        this.channels.add(channel);
        const late = setTimeout(() => channel.destroy(), this.options.handshakeMs ?? 10_000);
        const forget = () => {
            clearTimeout(late);
            this.channels.delete(channel);
        };
        channel.once('close', forget);

        const server = tls.createServer({
            ...this.options.tls(),
            minVersion: 'TLSv1.3',
            // Computers present self-signed certificates; the key is what counts,
            // and TLS itself proves the visitor holds its private half.
            requestCert: true,
            rejectUnauthorized: false,
            // Every connection proves the key again.
            secureOptions: constants.SSL_OP_NO_TICKET,
            ALPNProtocols: ['http/1.1']
        });
        server.once('tlsClientError', () => channel.destroy());
        server.once('secureConnection', (socket) => {
            clearTimeout(late);
            socket.on('error', () => socket.destroy());
            const certificate = socket.getPeerX509Certificate();
            const key = certificate
                ? crypto.createHash('sha256').update(certificate.publicKey.export({ type: 'spki', format: 'der' })).digest('hex')
                : null;
            if (!key || !this.allows(key)) {
                socket.destroy();
                channel.destroy();
                return;
            }
            this.admitted.set(socket, { key, refused: false });
            socket.once('close', () => {
                this.admitted.delete(socket);
                forget();
                channel.destroy();
            });
            markRelayConnection(socket, originator, key);
            this.options.accept(socket);
        });
        server.emit('connection', channel);
    }

    /**
     * Cuts computers that may no longer connect. One pass of grace lets the
     * answer to a join reach the computer whose one-time key it used up.
     */
    sweep(): void {
        for (const [socket, visitor] of this.admitted) {
            if (this.allows(visitor.key)) visitor.refused = false;
            else if (visitor.refused) socket.destroy();
            else visitor.refused = true;
        }
    }

    closeAll(): void {
        for (const socket of this.admitted.keys()) socket.destroy();
        for (const channel of this.channels) channel.destroy();
    }

    private allows(key: string): boolean {
        try {
            return this.options.allowed(key);
        } catch {
            // The database is being restored or is closed.
            return false;
        }
    }
}
