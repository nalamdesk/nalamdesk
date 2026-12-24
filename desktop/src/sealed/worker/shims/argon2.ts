/** `argon2` for the worker, with the settings the server's library uses. */
import { argon2id, argon2Verify } from 'hash-wasm';

export const hash = (password: string) => argon2id({
    password, salt: globalThis.crypto.getRandomValues(new Uint8Array(16)),
    iterations: 3, parallelism: 4, memorySize: 65536, hashLength: 32, outputType: 'encoded'
});

export const verify = (stored: string, password: string) => argon2Verify({ hash: stored, password });
