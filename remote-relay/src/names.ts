// A clinic's name follows from its SSH key, so nobody else can claim it and
// the relay keeps no list of names (docs/architecture/remote-access-relay.md).

import { createHash } from 'node:crypto';

const PREFIX = 'nalamdesk-relay-name:v1:';
const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
/** The SSH wire form of an Ed25519 public key starts with its type. */
const ED25519_BLOB_HEAD = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), Buffer.from([0, 0, 0, 32])]);

/** RFC 4648 base32, lower case, without padding. */
export function base32(data: Buffer): string {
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

/** The label for a raw 32-byte Ed25519 public key. */
export function clinicLabel(publicKey: Buffer): string {
    return base32(createHash('sha256').update(PREFIX).update(publicKey).digest().subarray(0, 16));
}

/** The raw key inside an SSH `ssh-ed25519` public key blob, or null for anything else. */
export function ed25519FromBlob(blob: Buffer): Buffer | null {
    if (blob.length !== ED25519_BLOB_HEAD.length + 32 || !blob.subarray(0, ED25519_BLOB_HEAD.length).equals(ED25519_BLOB_HEAD)) return null;
    return blob.subarray(ED25519_BLOB_HEAD.length);
}

/** What a relay address carries so a connector can check the relay's host key. */
export function hostKeyFingerprint(blob: Buffer): string {
    return createHash('sha256').update(blob).digest('base64url');
}
