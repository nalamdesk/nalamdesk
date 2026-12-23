import { describe, expect, it } from 'vitest';
import vectors from '../../../../cloud/backup/test/protocol.json';
import { backupMessages, canonicalRecoveryCode, keyId, restoreKeyFromRecoveryCode } from './backupProtocol';

// The API checks the same file (cloud/backup/test/protocol.spec.ts).
describe('private backup protocol', () => {
    it('builds the pinned messages and key IDs', () => {
        expect(backupMessages.enrol(vectors.enrol.input)).toBe(vectors.enrol.message);
        expect(backupMessages.addCode(vectors.addCode.input)).toBe(vectors.addCode.message);
        expect(keyId(vectors.restorePublicKey)).toBe(vectors.restoreKeyId);
    });

    // A change here would lock every clinic out of its stored copies.
    it('always derives the same restore key from a recovery code', () => {
        const typed = ` ${vectors.recoveryCode.toLowerCase().replace(/-/g, ' ')} `;
        expect(restoreKeyFromRecoveryCode(vectors.recoveryCode).publicKey).toBe(vectors.restorePublicKey);
        expect(restoreKeyFromRecoveryCode(typed).publicKey).toBe(vectors.restorePublicKey);
    });

    it('derives nothing from a secret that is not a recovery code', () => {
        for (const weak of ['', 'password123', 'AAAA-BBBB', 'G'.repeat(32), undefined]) {
            expect(canonicalRecoveryCode(weak)).toBeNull();
        }
        expect(() => restoreKeyFromRecoveryCode('clinic2026')).toThrow('INVALID_RECOVERY_CODE');
    });
});
