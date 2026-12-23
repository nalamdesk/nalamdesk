// A joined computer's own key pair (EC P-256). The private half never leaves
// the computer; the server keeps the SHA-256 of the public half.

import * as crypto from 'node:crypto';

/** A new private key, PEM. */
export function createDeviceKey(): string {
    return crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
        .privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
}

/** The private scalar of a key, base64url: short enough to go in a join link. */
export function deviceKeyScalar(privateKeyPem: string): string {
    return crypto.createPrivateKey(privateKeyPem).export({ format: 'jwk' }).d!;
}

/** The private key, PEM, for a scalar made by `deviceKeyScalar`. */
export function deviceKeyFromScalar(scalar: string): string {
    const d = Buffer.from(scalar, 'base64url');
    const curve = crypto.createECDH('prime256v1');
    curve.setPrivateKey(d);
    const point = curve.getPublicKey();
    return crypto.createPrivateKey({
        key: {
            kty: 'EC', crv: 'P-256', d: d.toString('base64url'),
            x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url')
        },
        format: 'jwk'
    }).export({ type: 'pkcs8', format: 'pem' }) as string;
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
