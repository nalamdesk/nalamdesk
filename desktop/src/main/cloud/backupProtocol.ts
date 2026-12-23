import * as crypto from 'node:crypto';
import { rawPublicKey, type KeyPair } from './DeviceIdentity';

// The desktop side of the private backup API (cloud/backup/README.md). The
// signed messages must match cloud/backup/src/protocol.ts; both are tested
// against cloud/backup/test/protocol.json.

/** Stable ID of a public key (raw 32 bytes, base64). */
export function keyId(publicKey: string): string {
    return crypto.createHash('sha256').update(Buffer.from(publicKey, 'base64')).digest('hex');
}

export const backupMessages = {
    enrol: (m: { restorePublicKey: string; uploadPublicKey: string; clinicName: string; phone: string; timestamp: string }) =>
        JSON.stringify(['nalamdesk-backup-enrol-v1', m.restorePublicKey, m.uploadPublicKey, m.clinicName, m.phone, m.timestamp]),
    addCode: (m: { backupId: string; restorePublicKey: string; timestamp: string }) =>
        JSON.stringify(['nalamdesk-backup-code-v1', m.backupId, m.restorePublicKey, m.timestamp])
};

/**
 * A recovery code as the app writes it (`XXXXXXXX-XXXXXXXX-XXXXXXXX-XXXXXXXX`),
 * or null. Only these 128-bit codes may derive a cloud key: a weaker secret
 * could be guessed by whoever holds the public key.
 */
export function canonicalRecoveryCode(input: unknown): string | null {
    const hex = String(input ?? '').replace(/[\s-]/g, '').toUpperCase();
    return /^[0-9A-F]{32}$/.test(hex) ? hex.match(/.{8}/g)!.join('-') : null;
}

// PKCS #8 wrapper for a raw 32-byte Ed25519 private key (RFC 8410).
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

/**
 * The key that lists and downloads a clinic's copies. It comes from the
 * recovery code alone, so a new computer needs nothing else, and NalamDesk
 * holds only the public half. It never opens a backup.
 */
export function restoreKeyFromRecoveryCode(recoveryCode: string): KeyPair {
    const code = canonicalRecoveryCode(recoveryCode);
    if (!code) throw new Error('INVALID_RECOVERY_CODE');
    const seed = Buffer.from(crypto.hkdfSync('sha256', code.replace(/-/g, ''), 'nalamdesk-backup', 'restore-key-v1', 32));
    const der = Buffer.concat([ED25519_PKCS8_PREFIX, seed]);
    try {
        const privateKey = crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
        return { publicKey: rawPublicKey(privateKey), privateKey };
    } finally {
        seed.fill(0);
        der.fill(0);
    }
}
