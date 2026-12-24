/**
 * What a device and the journal say to each other: several envelopes in one
 * body, and the signature that shows a request comes from an approved device.
 */
import { concatBytes, fromBase64Url, SealedError, toBase64Url } from './bytes';
import { ID_PATTERN } from './envelope';

/** `length | envelope`, repeated. A length of zero keeps a quiet stream open. */
export function frame(envelope: Uint8Array): Uint8Array {
    const length = new Uint8Array(4);
    new DataView(length.buffer).setUint32(0, envelope.length);
    return concatBytes([length, envelope]);
}

/** Splits a stream of frames that arrives in pieces. */
export class FrameReader {
    private pending = new Uint8Array(0);

    push(chunk: Uint8Array): Uint8Array[] {
        this.pending = concatBytes([this.pending, chunk]);
        const envelopes: Uint8Array[] = [];
        let at = 0;
        while (this.pending.length - at >= 4) {
            const length = new DataView(this.pending.buffer, this.pending.byteOffset + at).getUint32(0);
            if (this.pending.length - at - 4 < length) break;
            if (length) envelopes.push(this.pending.slice(at + 4, at + 4 + length));
            at += 4 + length;
        }
        this.pending = this.pending.slice(at);
        return envelopes;
    }

    /** True when the stream stopped between two frames, not inside one. */
    get complete() { return this.pending.length === 0; }
}

export function readFrames(body: Uint8Array): Uint8Array[] {
    const reader = new FrameReader();
    const envelopes = reader.push(body);
    if (!reader.complete) throw new SealedError('The reply was cut short');
    return envelopes;
}

/** A request older or newer than this is refused. */
export const CLOCK_SKEW_SECONDS = 300;

export interface SignedRequest {
    method: string;
    /** Path with its query, exactly as sent. */
    url: string;
    device: string;
    /** Seconds since 1970. */
    time: number;
}

const signedText = (r: SignedRequest) => new TextEncoder().encode(`NDA1\n${r.method}\n${r.url}\n${r.device}\n${r.time}`);

export async function signRequest(signingKey: CryptoKey, request: SignedRequest): Promise<string> {
    const signature = await globalThis.crypto.subtle.sign('Ed25519', signingKey, signedText(request));
    return `Sealed ${request.device} ${request.time} ${toBase64Url(new Uint8Array(signature))}`;
}

export function parseAuthorization(value: string | undefined): { device: string; time: number; signature: Uint8Array } | null {
    const match = /^Sealed ([A-Za-z0-9_-]+) (\d{1,12}) ([A-Za-z0-9_-]{86})$/.exec(value ?? '');
    if (!match || !ID_PATTERN.test(match[1])) return null;
    return { device: match[1], time: Number(match[2]), signature: fromBase64Url(match[3]) };
}

export function verifyRequest(publicKey: CryptoKey, request: SignedRequest, signature: Uint8Array): Promise<boolean> {
    return globalThis.crypto.subtle.verify('Ed25519', publicKey, signature, signedText(request));
}
