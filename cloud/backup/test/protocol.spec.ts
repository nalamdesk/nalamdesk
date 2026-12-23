import { describe, expect, it } from 'vitest';
import { backupMessages, keyId } from '../src/protocol.js';
import vectors from './protocol.json' with { type: 'json' };

// The desktop builds the same strings and checks them against the same file.
describe('backup protocol vectors', () => {
    it('builds the pinned messages and key IDs', () => {
        expect(keyId(vectors.restorePublicKey)).toBe(vectors.restoreKeyId);
        expect(backupMessages.enrol(vectors.enrol.input)).toBe(vectors.enrol.message);
        expect(backupMessages.addCode(vectors.addCode.input)).toBe(vectors.addCode.message);
    });
});
