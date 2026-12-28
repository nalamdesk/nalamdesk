/**
 * The copy of the journal that outlives the server, in S3. Everything the
 * service keeps for good goes there before the device is told it is saved.
 *
 * A name is only ever created if nothing holds it (`If-None-Match: *`), so S3
 * decides which of two writers got there first. That holds for one copy of the
 * service or several.
 *
 * Requests are signed here (AWS Signature Version 4), so the service needs no
 * AWS library.
 */
import { createHash, createHmac } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { Refused } from './refused';

export interface Offsite {
    /**
     * Creates `name`. Null once it holds `contents`, whether this call or an
     * earlier one put them there; otherwise what holds the name instead.
     */
    create(name: string, contents: Uint8Array): Promise<Buffer | null>;
    remove(name: string): Promise<void>;
}

export interface Credentials {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
}

export const UNCONFIRMED = 'The save could not be confirmed. Check whether it is there before entering it again.';

const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');
const hmac = (key: Uint8Array | string, data: string) => createHmac('sha256', key).update(data).digest();
const encode = (segment: string) => encodeURIComponent(segment).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** The Authorization header for one request. `path` is already encoded. */
export function sign(request: { method: string; host: string; path: string; headers: Record<string, string>; payloadHash: string },
    credentials: Credentials, region: string, now: Date): Record<string, string> {
    const amzDate = now.toISOString().replace(/[-:]|\.\d{3}/g, '');
    const headers: Record<string, string> = {
        ...request.headers,
        host: request.host,
        'x-amz-content-sha256': request.payloadHash,
        'x-amz-date': amzDate,
        ...(credentials.sessionToken ? { 'x-amz-security-token': credentials.sessionToken } : {})
    };
    const names = Object.keys(headers).map((name) => name.toLowerCase()).sort();
    const value = (name: string) => String(Object.entries(headers).find(([key]) => key.toLowerCase() === name)![1]).trim().replace(/ +/g, ' ');
    const signed = names.join(';');
    const canonical = [request.method, request.path, '', ...names.map((name) => `${name}:${value(name)}`), '', signed, request.payloadHash].join('\n');
    const scope = `${amzDate.slice(0, 8)}/${region}/s3/aws4_request`;
    const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
    const key = [amzDate.slice(0, 8), region, 's3', 'aws4_request'].reduce<Uint8Array | string>(hmac, `AWS4${credentials.secretAccessKey}`);
    const { host: _host, ...sent } = headers;
    return {
        ...sent,
        authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope},SignedHeaders=${signed},Signature=${hmac(key, toSign).toString('hex')}`
    };
}

/** From the environment, as AWS Lambda gives them, or a file holding the answer of `aws sts assume-role`. */
export function credentialsFrom(env: NodeJS.ProcessEnv): () => Promise<Credentials> {
    const file = env['NALAMDESK_SEALED_CREDENTIALS'];
    if (file) {
        // Read each time: the host renews it under the running service.
        return async () => {
            const { Credentials: held } = JSON.parse(await fs.readFile(file, 'utf8'));
            return { accessKeyId: held.AccessKeyId, secretAccessKey: held.SecretAccessKey, sessionToken: held.SessionToken };
        };
    }
    return async () => {
        const accessKeyId = env['AWS_ACCESS_KEY_ID'];
        const secretAccessKey = env['AWS_SECRET_ACCESS_KEY'];
        if (!accessKeyId || !secretAccessKey) throw new Error('No AWS credentials');
        return { accessKeyId, secretAccessKey, sessionToken: env['AWS_SESSION_TOKEN'] };
    };
}

export interface S3Options {
    bucket: string;
    region: string;
    /** In front of every name, ending in a slash. */
    prefix?: string;
    credentials: () => Promise<Credentials>;
    /**
     * Where to send requests instead of S3 itself, for a service with no way
     * out: a proxy that passes them to this bucket and nowhere else.
     */
    via?: string;
    fetch?: typeof fetch;
    /** Waits between tries; the first try needs none. */
    delaysMs?: number[];
    timeoutMs?: number;
}

/** All three tries fit inside the 30 seconds a device waits for its answer. */
const TIMEOUT_MS = 8000;
const DELAYS_MS = [500, 1000];
/** A large copy gets longer: a second for each megabyte. */
const perSize = (bytes: number) => Math.ceil(bytes / (1024 * 1024)) * 1000;

export class S3Offsite implements Offsite {
    private readonly host: string;

    constructor(private readonly options: S3Options) {
        this.host = `${options.bucket}.s3.${options.region}.amazonaws.com`;
    }

    async create(name: string, contents: Uint8Array): Promise<Buffer | null> {
        return this.attempt(`create ${name}`, async () => {
            const put = await this.request('PUT', name, contents, { 'if-none-match': '*' });
            if (put.ok) return { value: null };
            if (put.status === 412) {
                const held = await this.request('GET', name);
                // Gone again between the two: try again.
                if (held.status === 404) return null;
                if (!held.ok) throw new Error(`GET answered ${held.status}`);
                const there = Buffer.from(await held.arrayBuffer());
                return { value: there.equals(contents) ? null : there };
            }
            // 409: it was being deleted as this was written. S3 says to send it again.
            throw new Error(`PUT answered ${put.status}`);
        }, perSize(contents.length));
    }

    async remove(name: string): Promise<void> {
        await this.attempt(`remove ${name}`, async () => {
            const answer = await this.request('DELETE', name);
            if (!answer.ok && answer.status !== 404) throw new Error(`DELETE answered ${answer.status}`);
            return { value: null };
        });
    }

    /** Tries until it has an answer. `null` from `once` means: not yet. */
    private async attempt<T>(what: string, once: () => Promise<{ value: T } | null>, extraMs = 0): Promise<T> {
        const delays = this.options.delaysMs ?? DELAYS_MS;
        const until = Date.now() + 2 * ((this.options.timeoutMs ?? TIMEOUT_MS) + extraMs);
        for (let tried = 0; ; tried++) {
            try {
                const answer = await once();
                if (answer) return answer.value;
                throw new Error('it changed while being read');
            } catch (error) {
                if (tried >= delays.length || Date.now() >= until) {
                    console.error(`[journal] could not ${what} in S3`, (error as Error).message);
                    throw new Refused(UNCONFIRMED, 503);
                }
            }
            await new Promise((resolve) => setTimeout(resolve, delays[tried]));
        }
    }

    private async request(method: string, name: string, body?: Uint8Array, headers: Record<string, string> = {}): Promise<Response> {
        const path = `/${`${this.options.prefix ?? ''}${name}`.split('/').map(encode).join('/')}`;
        const signed = sign({ method, host: this.host, path, headers, payloadHash: sha256(body ?? '') },
            await this.options.credentials(), this.options.region, new Date());
        return (this.options.fetch ?? fetch)(`${this.options.via ?? `https://${this.host}`}${path}`, {
            method, headers: signed, body: body as BodyInit | undefined,
            signal: AbortSignal.timeout((this.options.timeoutMs ?? TIMEOUT_MS) + perSize(body?.length ?? 0))
        });
    }
}
