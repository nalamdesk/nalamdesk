// What a clinic needs to reach a relay, and what a relay will call the clinic
// (docs/architecture/remote-access-relay.md).

import * as crypto from 'node:crypto';

export interface RelayAddress {
    domain: string;
    port: number;
    /** SHA-256 of the accepted SSH host keys, base64url. */
    hostKeys: string[];
}

/** `<domain>[:<port>]#<host key>[,<next host key>]`, or null for anything else. */
export function parseRelayAddress(input: string): RelayAddress | null {
    const match = /^([a-z0-9-]+(?:\.[a-z0-9-]+)*)(?::(\d{1,5}))?#([A-Za-z0-9_-]{43}(?:,[A-Za-z0-9_-]{43})?)$/i.exec(input.trim());
    if (!match) return null;
    const port = match[2] === undefined ? 443 : Number(match[2]);
    if (port < 1 || port > 65535) return null;
    return { domain: match[1].toLowerCase(), port, hostKeys: match[3].split(',') };
}

/** What a relay address carries for one of the relay's SSH host keys. */
export function hostKeyFingerprint(blob: Buffer): string {
    return crypto.createHash('sha256').update(blob).digest('base64url');
}

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

/** RFC 4648 base32, lower case, without padding. */
function base32(data: Buffer): string {
    let out = '';
    let bits = 0;
    let value = 0;
    for (const byte of data) {
        value = ((value << 8) | byte) & 0x1fff;
        bits += 8;
        while (bits >= 5) {
            out += BASE32[(value >>> (bits - 5)) & 31];
            bits -= 5;
        }
    }
    if (bits) out += BASE32[(value << (5 - bits)) & 31];
    return out;
}

/** The clinic's label at any relay, from its raw 32-byte Ed25519 public key. */
export function clinicLabel(publicKey: Buffer): string {
    return base32(crypto.createHash('sha256').update('nalamdesk-relay-name:v1:').update(publicKey).digest().subarray(0, 16));
}
