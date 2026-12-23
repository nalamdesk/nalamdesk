// Where a request came from. Connections that arrive through the remote-access
// relay are marked in this process, on the socket itself: neither a header nor
// an address can add or remove the mark. The address of such a visitor is only
// what the relay reported, so it is labelled and never counts as local.

import type { FastifyRequest } from 'fastify';
import { addressKey } from './rate-limit';

const relayed = new WeakMap<object, { address: string; clientKey: string | null }>();

/**
 * Marks a socket as opened through the relay, with the address the relay
 * reported and, when the visitor proved one in the TLS handshake, the SHA-256
 * of its public key.
 */
export function markRelayConnection(socket: object, reportedAddress: string, clientKey: string | null = null): void {
    // Shown in audit entries, so keep only what an IP address can contain.
    const address = String(reportedAddress).replace(/[^0-9a-fA-F.:]/g, '').slice(0, 45) || 'unknown';
    relayed.set(socket, { address, clientKey });
}

export interface ClientOrigin {
    /** For audit entries and stored sessions; `relay:` marks a reported address. */
    address: string;
    /** What attempts from this address are counted under. */
    limitKey: string;
    viaRelay: boolean;
    /** This very computer. Never true through the relay. */
    local: boolean;
    /** Through the relay, the hash of the key the visitor proved; otherwise null. */
    clientKey: string | null;
}

export function clientOrigin(request: Pick<FastifyRequest, 'ip' | 'raw'>): ClientOrigin {
    const visitor = relayed.get(request.raw.socket);
    if (visitor) {
        // request.ip may come from X-Forwarded-For, which the visitor controls here.
        const { address, clientKey } = visitor;
        return { address: `relay:${address}`, limitKey: `relay:${addressKey(address)}`, viaRelay: true, local: false, clientKey };
    }
    const ip = request.ip;
    return { address: ip, limitKey: addressKey(ip), viaRelay: false, local: ip === '127.0.0.1' || ip === '::1', clientKey: null };
}
