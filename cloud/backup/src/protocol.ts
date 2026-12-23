import * as crypto from 'node:crypto';

// Messages both sides sign. The desktop builds the same strings
// (desktop/src/main/cloud/backupProtocol.ts); test/protocol.json pins them.

/** Stable ID of a public key (raw 32 bytes, base64). */
export function keyId(publicKey: string): string {
    return crypto.createHash('sha256').update(Buffer.from(publicKey, 'base64')).digest('hex');
}

export const backupMessages = {
    /** Signed by both the recovery code's key and the computer's upload key. */
    enrol: (m: { restorePublicKey: string; uploadPublicKey: string; clinicName: string; phone: string; timestamp: string }) =>
        JSON.stringify(['nalamdesk-backup-enrol-v1', m.restorePublicKey, m.uploadPublicKey, m.clinicName, m.phone, m.timestamp]),
    /** Signed by a new recovery code's key, to add it to an existing folder. */
    addCode: (m: { backupId: string; restorePublicKey: string; timestamp: string }) =>
        JSON.stringify(['nalamdesk-backup-code-v1', m.backupId, m.restorePublicKey, m.timestamp])
};

/** Where a clinic's backup lives. Versioning keeps the earlier copies. */
export const objectKey = (backupId: string) => `clinics/${backupId}/backup.ndbackup`;
