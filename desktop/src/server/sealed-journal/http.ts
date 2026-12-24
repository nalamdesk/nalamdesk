/**
 * The journal over HTTP. Every request about a clinic is signed by one of its
 * approved devices; an unknown clinic and a bad signature get the same answer.
 */
import fastifyStatic from '@fastify/static';
import Fastify, { FastifyInstance, FastifyRequest } from 'fastify';
import { concatBytes } from '../../shared/sealed/bytes';
import { readHeader } from '../../shared/sealed/envelope';
import { importRoster } from '../../shared/sealed/ticket';
import { CLOCK_SKEW_SECONDS, frame, parseAuthorization, verifyRequest } from '../../shared/sealed/wire';
import { Journal, Refused } from './journal';

export const MAX_ENTRY_BYTES = 32 * 1024 * 1024;
export const MAX_SNAPSHOT_BYTES = 256 * 1024 * 1024;
const HEARTBEAT_MS = 25_000;
const MAX_LISTENERS = 100;
/** A listener this far behind is dropped; it catches up when it returns. */
const MAX_BUFFERED = 16 * 1024 * 1024;
const OCTETS = 'application/octet-stream';
/** For the pages served here: nothing from anywhere else, and no inline script. */
const PAGE_HEADERS: Record<string, string> = {
    'content-security-policy': "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff'
};

export interface JournalServerOptions {
    now?: () => number;
    /** A built web folder to serve beside the journal. */
    webRoot?: string;
}

export function createJournalServer(journal: Journal, options: JournalServerOptions = {}): FastifyInstance {
    const now = options.now ?? Date.now;
    const app = Fastify({ logger: false, forceCloseConnections: true });
    app.addContentTypeParser(OCTETS, { parseAs: 'buffer' }, (_request, body, done) => done(null, body));

    if (options.webRoot) {
        app.register(fastifyStatic, {
            root: options.webRoot,
            setHeaders: (response) => {
                for (const [name, value] of Object.entries(PAGE_HEADERS)) response.setHeader(name, value);
            }
        });
    }

    app.setErrorHandler((error: any, _request, reply) => {
        const status = error instanceof Refused ? error.status : error.statusCode ?? 500;
        if (status >= 500) console.error('[journal]', error);
        reply.status(status).send({ error: status >= 500 ? 'Something went wrong' : error.message });
    });

    /** The clinic and the approved device that signed the request. */
    const signedIn = async (request: FastifyRequest) => {
        const auth = parseAuthorization(request.headers.authorization);
        const seconds = Math.floor(now() / 1000);
        // Said first, so that a device with a wrong clock can correct itself.
        if (auth && Math.abs(seconds - auth.time) > CLOCK_SKEW_SECONDS) throw new Refused(`Clock ${seconds}`, 401);
        const clinic = auth && await journal.clinic((request.params as { clinic: string }).clinic).catch(() => null);
        const has = (map: object) => !!auth && Object.prototype.hasOwnProperty.call(map, auth.device);
        const signedBy = async (key: CryptoKey) => verifyRequest(key,
            { method: request.method, url: request.url, device: auth!.device, time: auth!.time }, auth!.signature);
        if (clinic && auth && has(clinic.roster) && await signedBy(clinic.roster[auth.device])) {
            return { clinic, device: auth.device };
        }
        // Said only to the removed device itself, so that it can stop.
        if (clinic && auth && has(clinic.devices.former) &&
            await signedBy((await importRoster({ former: clinic.devices.former[auth.device] }))['former'])) {
            throw new Refused('This device was removed from the clinic', 403);
        }
        throw new Refused('Not an approved device', 401);
    };

    // Checked before the body is read, so that a stranger cannot make the
    // service take in a large one.
    const callers = new WeakMap<FastifyRequest, Awaited<ReturnType<typeof signedIn>>>();
    const onRequest = async (request: FastifyRequest) => { callers.set(request, await signedIn(request)); };
    const caller = (request: FastifyRequest) => callers.get(request)!;

    const entryNumber = (request: FastifyRequest, name: 'after' | 'newer' | 'limit'): number => {
        const value = Number((request.query as Record<string, string | undefined>)[name] ?? 0);
        if (!Number.isSafeInteger(value) || value < 0) throw new Refused(`${name} must be an entry number`, 400);
        return value;
    };
    const after = (request: FastifyRequest) => entryNumber(request, 'after');

    const body = (request: FastifyRequest): Buffer => {
        if (!Buffer.isBuffer(request.body)) throw new Refused('Expected a sealed envelope', 400);
        return request.body;
    };

    const framed = (entries: Uint8Array[]) => Buffer.from(concatBytes(entries.map(frame)));

    app.get('/v1/clinics/:clinic/entries', { onRequest }, async (request, reply) => {
        const { clinic } = caller(request);
        const limit = entryNumber(request, 'limit') || undefined;
        return reply.type(OCTETS).send(framed(await journal.entriesAfter(clinic, after(request), limit)));
    });

    app.get('/v1/clinics/:clinic/chain', { onRequest }, async (request, reply) => {
        const { clinic } = caller(request);
        return reply.type(OCTETS).send(Buffer.from(journal.chainAfter(clinic, after(request))));
    });

    app.post('/v1/clinics/:clinic/entries', { onRequest, bodyLimit: MAX_ENTRY_BYTES }, async (request, reply) => {
        const { clinic, device } = caller(request);
        const from = after(request);
        if (await journal.append(clinic, body(request), device) === 'stored') return reply.status(201).send();
        return reply.status(409).type(OCTETS).send(framed(await journal.entriesAfter(clinic, from)));
    });

    app.post('/v1/clinics/:clinic/turn', { onRequest }, async (request, reply) => {
        const { clinic, device } = caller(request);
        const from = after(request);
        const left = new AbortController();
        reply.raw.on('close', () => left.abort());
        await journal.turn(clinic, device, left.signal);
        return reply.type(OCTETS).send(framed(await journal.entriesAfter(clinic, from)));
    });

    app.put('/v1/clinics/:clinic/snapshot', { onRequest, bodyLimit: MAX_SNAPSHOT_BYTES }, async (request, reply) => {
        const { clinic, device } = caller(request);
        await journal.addSnapshot(clinic, body(request), device);
        return reply.status(201).send();
    });

    app.get('/v1/clinics/:clinic/snapshot', { onRequest }, async (request, reply) => {
        const { clinic } = caller(request);
        const snapshot = await journal.latestSnapshot(clinic);
        if (!snapshot) throw new Refused('No snapshot yet', 404);
        // A device with a copy of its own asks only for one that is well ahead of it.
        const newer = entryNumber(request, 'newer');
        if (newer && readHeader(snapshot).n <= newer) throw new Refused('No newer snapshot', 404);
        return reply.type(OCTETS).send(snapshot);
    });

    // Held open: what the device missed, then each new entry as it is stored.
    app.get('/v1/clinics/:clinic/live', { onRequest }, async (request, reply) => {
        const { clinic, device } = caller(request);
        const from = after(request);
        if (clinic.listeners.size >= MAX_LISTENERS) throw new Refused('Too many connections for this clinic', 429);
        reply.hijack();
        const stream = reply.raw;
        stream.writeHead(200, { 'content-type': OCTETS, 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
        const send = (envelope: Uint8Array) => {
            if (stream.writableLength > MAX_BUFFERED) stream.destroy();
            else stream.write(frame(envelope));
        };
        // Listening before reading what was missed loses nothing; a device skips repeats.
        const stop = journal.listen(clinic, { device, send, drop: () => stream.destroy() });
        const heartbeat = setInterval(() => stream.write(new Uint8Array(4)), HEARTBEAT_MS);
        heartbeat.unref?.();
        stream.on('close', () => { stop(); clearInterval(heartbeat); });
        stream.write(new Uint8Array(4));
        try {
            for (let next = from; !stream.destroyed;) {
                const missed = await journal.entriesAfter(clinic, next);
                if (!missed.length) break;
                missed.forEach(send);
                next += missed.length;
            }
        } catch (error) {
            // The reply has started, so it can only be ended.
            console.error('[journal]', error);
            stream.destroy();
        }
    });

    return app;
}
