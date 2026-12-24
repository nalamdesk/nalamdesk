/** `node:crypto` for the worker: the one synchronous hash the records code takes. */
import { createSHA256 } from 'hash-wasm';

let hasher: Awaited<ReturnType<typeof createSHA256>> | null = null;

/** Must be awaited before the first hash. */
export const hashReady = createSHA256().then((made) => { hasher = made; });

export function createHash(algorithm: string) {
    if (algorithm !== 'sha256') throw new Error(`Hash ${algorithm} is not available in the browser`);
    const parts: Array<string | Uint8Array> = [];
    const hash = {
        update(data: string | Uint8Array) {
            parts.push(data);
            return hash;
        },
        digest(encoding: 'hex') {
            if (!hasher || encoding !== 'hex') throw new Error('The hash is not ready');
            hasher.init();
            for (const part of parts) hasher.update(part);
            return hasher.digest('hex');
        }
    };
    return hash;
}
