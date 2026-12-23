// A joined computer's own key pair (EC P-256). The private half never leaves
// the computer; the server keeps the SHA-256 of the public half.

import * as crypto from 'node:crypto';

/** A new private key, PEM. */
export function createDeviceKey(): string {
    return crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
        .privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
}

/** What a computer sends to register: the public half (DER SubjectPublicKeyInfo), base64. */
export function devicePublicKey(privateKeyPem: string): string {
    return crypto.createPublicKey(privateKeyPem).export({ type: 'spki', format: 'der' }).toString('base64');
}

/** The hash the server keeps for a sent public key, or null when it is not a P-256 public key. */
export function devicePublicKeyHash(publicKey: unknown): string | null {
    if (typeof publicKey !== 'string' || publicKey.length > 200) return null;
    try {
        const key = crypto.createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' });
        if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') return null;
        return crypto.createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex');
    } catch {
        return null;
    }
}
