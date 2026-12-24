/** Byte helpers that work the same in a browser and in Node. */

export const hex = (bytes: Uint8Array): string =>
    Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
    return hex(await sha256(bytes));
}

export async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
    return new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
}

export function toBase64Url(bytes: Uint8Array): string {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(text: string): Uint8Array {
    if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new SealedError('Not base64url text');
    const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

export function concatBytes(parts: Uint8Array[]): Uint8Array {
    const all = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
    let offset = 0;
    for (const part of parts) {
        all.set(part, offset);
        offset += part.length;
    }
    return all;
}

/** Something sealed, or claiming to be, was refused. */
export class SealedError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'SealedError';
    }
}

async function throughStream(bytes: Uint8Array, stream: any, limit: number): Promise<Uint8Array> {
    const reader = new Response(new Blob([bytes]).stream().pipeThrough(stream)).body!.getReader();
    const parts: Uint8Array[] = [];
    let total = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) return concatBytes(parts);
        total += value.length;
        if (total > limit) {
            await reader.cancel();
            throw new SealedError('Unpacks to more than it may');
        }
        parts.push(value);
    }
}

export function compress(bytes: Uint8Array): Promise<Uint8Array> {
    const Compression = (globalThis as any).CompressionStream;
    return throughStream(bytes, new Compression('deflate-raw'), Number.MAX_SAFE_INTEGER);
}

export async function decompress(bytes: Uint8Array, limit: number): Promise<Uint8Array> {
    const Decompression = (globalThis as any).DecompressionStream;
    try {
        return await throughStream(bytes, new Decompression('deflate-raw'), limit);
    } catch (error) {
        throw error instanceof SealedError ? error : new SealedError('Packed data is damaged');
    }
}
