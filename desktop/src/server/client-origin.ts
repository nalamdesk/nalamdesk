// Where a request came from. Connections that arrive through the remote-access
// relay are marked in this process, on the socket itself: neither a header nor
// an address can add or remove the mark. The address of such a visitor is only
// what the relay reported, so it is labelled and never counts as local.

import type { FastifyRequest } from 'fastify';
import { addressKey } from './rate-limit';

const relayed = new WeakMap<object, string>();

/** Marks a socket as opened through the relay, with the address the relay reported. */
export function markRelayConnection(socket: object, reportedAddress: string): void {
    // Shown in audit entries, so keep only what an IP address can contain.
    relayed.set(socket, String(reportedAddress).replace(/[^0-9a-fA-F.:]/g, '').slice(0, 45) || 'unknown');
}

export interface ClientOrigin {
    /** For audit entries and stored sessions; `relay:` marks a reported address. */
    address: string;
    /** What attempts from this address are counted under. */
    limitKey: string;
    viaRelay: boolean;
    /** This very computer. Never true through the relay. */
    local: boolean;
}

export function clientOrigin(request: Pick<FastifyRequest, 'ip' | 'raw'>): ClientOrigin {
    const reported = relayed.get(request.raw.socket);
    if (reported !== undefined) {
        // request.ip may come from X-Forwarded-For, which the visitor controls here.
        return { address: `relay:${reported}`, limitKey: `relay:${addressKey(reported)}`, viaRelay: true, local: false };
    }
    const ip = request.ip;
    return { address: ip, limitKey: addressKey(ip), viaRelay: false, local: ip === '127.0.0.1' || ip === '::1' };
}
