import { afterEach, describe, expect, it, vi } from 'vitest';
import { concatBytes } from './bytes';
import { CLINIC_KEY_BYTES, unwrapKey, wrapKey } from './keys';

/** What WebKit's Linux build says of about one new curve key in 256. */
const refused = () => new DOMException('The operation failed for an operation-specific reason', 'OperationError');

describe('a key wrapped with a one-off key pair', () => {
    afterEach(() => vi.restoreAllMocks());

    async function device() {
        const { subtle } = globalThis.crypto;
        const box = await subtle.generateKey('X25519', false, ['deriveBits']) as CryptoKeyPair;
        const raw = new Uint8Array(await subtle.exportKey('raw', box.publicKey));
        return { privateKey: box.privateKey, publicKeys: concatBytes([new Uint8Array(32), raw]) };
    }

    it('makes another pair when the browser refuses one', async () => {
        const { privateKey, publicKeys } = await device();
        const key = globalThis.crypto.getRandomValues(new Uint8Array(CLINIC_KEY_BYTES));
        const derive = vi.spyOn(globalThis.crypto.subtle, 'deriveBits').mockRejectedValueOnce(refused());

        const wrapped = await wrapKey(key, publicKeys, { clinic: 'clinic', epoch: 1 });

        // At least twice: a second pair whose public key starts with a zero byte (one in 256) is replaced too.
        expect(derive.mock.calls.length).toBeGreaterThanOrEqual(2);
        expect(await unwrapKey(wrapped, privateKey, publicKeys, { clinic: 'clinic', epoch: 1 })).toEqual(key);
    });

    it('gives up rather than loop when every pair is refused', async () => {
        const { publicKeys } = await device();
        vi.spyOn(globalThis.crypto.subtle, 'deriveBits').mockRejectedValue(refused());

        await expect(wrapKey(new Uint8Array(CLINIC_KEY_BYTES), publicKeys, { clinic: 'clinic', epoch: 1 }))
            .rejects.toThrow('operation-specific');
    });
});
