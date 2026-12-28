/**
 * The journal over HTTP. Every request about a clinic is signed by one of its
 * approved devices; an unknown clinic and a bad signature get the same answer.
 * Those without a signature: signing up, which needs an invitation; fetching a
 * sealed recovery, which needs the name only its code gives; and a new device
 * asking to be allowed in, which needs the Organisation ID and gets nothing
 * until a device of that organisation answers.
 */
import { relative, resolve } from 'node:path';
import fastifyStatic from '@fastify/static';
import Fastify, { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { concatBytes, fromBase64Url, toBase64Url } from '../../shared/sealed/bytes';
import { MAX_CALL_BYTES, MAX_REPLY_BYTES } from '../../shared/sealed/calls';
import { ID_PATTERN, readHeader } from '../../shared/sealed/envelope';
import { COMMITMENT_BYTES, JOIN_NONCE_BYTES } from '../../shared/sealed/join';
import { FILE_NAME_PATTERN, MAX_FILE_BYTES } from '../../shared/sealed/files';
import { MAX_LIST_BYTES, MAX_PART_BYTES, packNames, PART_PATTERN, unpackNames } from '../../shared/sealed/parts';
import { DEVICE_KEY_BYTES } from '../../shared/sealed/keys';
import { headersFor } from '../../shared/sealed/page-headers';
import { LOCATOR_PATTERN, RECOVERY_CODES } from '../../shared/sealed/recovery';
import { importRoster, STAFF_DEVICE_NAME } from '../../shared/sealed/ticket';
import { CLOCK_SKEW_SECONDS, frame, parseAuthorization, readFrames, verifyRequest } from '../../shared/sealed/wire';
import { Joins } from './joins';
import { Journal, Refused } from './journal';

export const MAX_ENTRY_BYTES = 32 * 1024 * 1024;
export const MAX_SNAPSHOT_BYTES = 256 * 1024 * 1024;
/** A clinic restored from an export arrives with all its records. Only someone invited gets this far. */
const MAX_SIGN_UP_BYTES = 64 * 1024 * 1024;
/** It carries a join code, which grows with every device removed. */
const MAX_RECOVERY_BYTES = 256 * 1024;
/** Three machines, and the devices that stand for the recovery codes. */
const MAX_FIRST_DEVICES = 3 + RECOVERY_CODES;
const MAX_JOIN_BYTES = 1024;
/** A join code: a key for each device ever removed, and two public keys for each there has been. */
const MAX_TICKET_BYTES = 256 * 1024;
const HEARTBEAT_MS = 25_000;
const MAX_LISTENERS = 100;
/** A busy clinic saves a few times a second at most; this stops a device that has run away. */
export const CLINIC_REQUESTS_PER_MINUTE = 3000;
/** A listener this far behind is dropped; it catches up when it returns. */
const MAX_BUFFERED = 16 * 1024 * 1024;
const OCTETS = 'application/octet-stream';
export interface JournalServerOptions {
    now?: () => number;
    /** A built web folder to serve beside the journal. */
    webRoot?: string;
    /** Origins of NalamDesk Cloud, which the served pages may call. */
    cloud?: string[];
    /** Signed requests one clinic may make in a minute. */
    perMinute?: number;
}

export function createJournalServer(journal: Journal, options: JournalServerOptions = {}): FastifyInstance {
    const now = options.now ?? Date.now;
    // The proxy in front names the address a request came from; it is used only to share out waiting joins.
    const app = Fastify({ logger: false, forceCloseConnections: true, trustProxy: 1 });
    const joins = new Joins(now);
    app.addContentTypeParser(OCTETS, { parseAs: 'buffer' }, (_request, body, done) => done(null, body));

    if (options.webRoot) {
        const root = resolve(options.webRoot);
        // The bare address is the way in, with whatever it was asked with.
        app.get('/', (request, reply) => reply.redirect(`/app.html${request.url.slice(1)}`));
        app.register(fastifyStatic, {
            root,
            setHeaders: (response, file) => {
                for (const [name, value] of Object.entries(headersFor(relative(root, file), options.cloud))) response.setHeader(name, value);
            }
        });
    }

    app.setErrorHandler((error: any, _request, reply) => {
        const status = error instanceof Refused ? error.status : error.statusCode ?? 500;
        // A refusal is meant: a clinic computer that is off is not a fault.
        const fault = status >= 500 && !(error instanceof Refused);
        if (fault) console.error('[journal]', error);
        reply.status(status).send({ error: fault ? 'Something went wrong' : error.message });
    });

    /** Each clinic's signed requests in the minute now running. */
    const counts = new Map<string, { minute: number; requests: number }>();
    const perMinute = options.perMinute ?? CLINIC_REQUESTS_PER_MINUTE;
    const count = (clinic: string) => {
        const minute = Math.floor(now() / 60_000);
        const seen = counts.get(clinic);
        if (seen?.minute !== minute) counts.set(clinic, { minute, requests: 1 });
        else if (++seen.requests > perMinute) throw new Refused('Too many requests from this organisation. Try again in a minute.', 429);
    };

    app.get('/healthz', async (_request, reply) => {
        const ok = await journal.healthy();
        return reply.status(ok ? 200 : 503).header('cache-control', 'no-store').send({ ok });
    });

    const assertClock = (time: number) => {
        const seconds = Math.floor(now() / 1000);
        if (Math.abs(seconds - time) > CLOCK_SKEW_SECONDS) throw new Refused(`Clock ${seconds}`, 401);
    };

    /** The clinic and the approved device that signed the request. */
    const signedIn = async (request: FastifyRequest) => {
        const auth = parseAuthorization(request.headers.authorization);
        // Said first, so that a device with a wrong clock can correct itself.
        if (auth) assertClock(auth.time);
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
            throw new Refused('This device was removed from the organisation', 403);
        }
        throw new Refused('Not an approved device', 401);
    };

    // Checked before the body is read, so that a stranger cannot make the
    // service take in a large one.
    const callers = new WeakMap<FastifyRequest, Awaited<ReturnType<typeof signedIn>>>();
    const onRequest = async (request: FastifyRequest) => {
        const found = await signedIn(request);
        // Counted after the signature, so that a stranger cannot use up a clinic's share.
        count(found.clinic.id);
        callers.set(request, found);
    };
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

    /** Whether the device knows of copies in parts. */
    const inParts = (request: FastifyRequest) => (request.query as Record<string, string | undefined>)['parts'] === '1';

    const framed = (entries: Uint8Array[]) => Buffer.from(concatBytes(entries.map(frame)));

    const invitation = (request: FastifyRequest) => /^Invite ([A-Za-z0-9_-]{22})$/.exec(request.headers.authorization ?? '')?.[1];
    const invited = async (request: FastifyRequest) => {
        const invite = invitation(request);
        if (!invite || !await journal.hasInvite(invite)) throw new Refused('Signing up needs an invitation', 401);
    };

    app.post('/v1/clinics', { onRequest: invited, bodyLimit: MAX_SIGN_UP_BYTES }, async (request, reply) => {
        await journal.signUp({ invite: invitation(request)!, ...readSignUp(request.body) });
        return reply.status(201).send();
    });

    app.get('/v1/recovery/:locator', async (request, reply) => {
        const sealed = await journal.recovery((request.params as { locator: string }).locator);
        if (!sealed) throw new Refused('No organisation has that recovery code', 404);
        return reply.type(OCTETS).header('cache-control', 'no-store').send(sealed);
    });

    const requestName = (request: FastifyRequest) => (request.params as { request: string }).request;
    const organisationName = (request: FastifyRequest) => (request.params as { organisation: string }).organisation;

    app.post('/v1/organisations/:organisation/joins', { bodyLimit: MAX_JOIN_BYTES }, async (request, reply) => {
        const asking = readJoinRequest(request.body);
        const clinic = await journal.clinicWith(organisationName(request));
        if (!clinic) throw new Refused('No organisation has that ID. Check it with your administrator.', 404);
        return reply.status(201).header('cache-control', 'no-store')
            .send({ request: joins.ask(clinic.id, organisationName(request), request.ip, asking), clinic: clinic.id });
    });

    app.get('/v1/organisations/:organisation/joins/:request', async (request, reply) =>
        reply.header('cache-control', 'no-store').send(joins.state(organisationName(request), requestName(request))));

    app.put('/v1/organisations/:organisation/joins/:request/nonce', { bodyLimit: MAX_JOIN_BYTES }, async (request, reply) => {
        joins.reveal(organisationName(request), requestName(request), readValue((request.body as any)?.nonce, JOIN_NONCE_BYTES));
        return reply.status(204).send();
    });

    app.delete('/v1/organisations/:organisation/joins/:request', async (request, reply) => {
        joins.end(organisationName(request), requestName(request));
        return reply.status(204).send();
    });

    app.post('/v1/clinics/:clinic/organisation', { onRequest }, async (request, reply) =>
        reply.send({ organisation: await journal.organisationOf(caller(request).clinic) }));

    app.get('/v1/clinics/:clinic/joins', { onRequest }, async (request, reply) =>
        reply.header('cache-control', 'no-store').send(joins.list(caller(request).clinic.id)));

    app.put('/v1/clinics/:clinic/joins/:request/review', { onRequest, bodyLimit: MAX_JOIN_BYTES }, async (request, reply) => {
        const { clinic, device } = caller(request);
        const nonce = readValue((request.body as any)?.nonce, JOIN_NONCE_BYTES);
        joins.review(clinic.id, requestName(request), { device, publicKeys: toBase64Url(clinic.devices.current[device]), nonce });
        return reply.status(204).send();
    });

    app.put('/v1/clinics/:clinic/joins/:request/ticket', { onRequest, bodyLimit: MAX_TICKET_BYTES }, async (request, reply) => {
        const { clinic, device } = caller(request);
        joins.answer(clinic.id, requestName(request), device, body(request));
        return reply.status(204).send();
    });

    app.delete('/v1/clinics/:clinic/joins/:request', { onRequest }, async (request, reply) => {
        joins.refuse(caller(request).clinic.id, requestName(request));
        return reply.status(204).send();
    });

    app.put('/v1/clinics/:clinic/recovery/:locator', { onRequest, bodyLimit: MAX_RECOVERY_BYTES }, async (request, reply) => {
        const { clinic } = caller(request);
        const holder = String((request.query as Record<string, string | undefined>)['device'] ?? '');
        await journal.addRecovery(clinic, holder, (request.params as { locator: string }).locator, body(request));
        return reply.status(201).send();
    });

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
        return reply.status(409).type(OCTETS).send(framed(await journal.entriesMissed(clinic, from)));
    });

    // An entry the journal lost when it was restored from an older copy.
    app.put('/v1/clinics/:clinic/entries', { onRequest, bodyLimit: MAX_ENTRY_BYTES }, async (request, reply) => {
        const { clinic } = caller(request);
        return reply.status(await journal.giveBack(clinic, body(request)) === 'stored' ? 201 : 409).send();
    });

    app.post('/v1/clinics/:clinic/turn', { onRequest }, async (request, reply) => {
        const { clinic, device } = caller(request);
        const from = after(request);
        const left = new AbortController();
        reply.raw.on('close', () => left.abort());
        await journal.turn(clinic, device, left.signal);
        return reply.type(OCTETS).send(framed(await journal.entriesMissed(clinic, from)));
    });

    app.put('/v1/clinics/:clinic/snapshot', { onRequest, bodyLimit: MAX_SNAPSHOT_BYTES }, async (request, reply) => {
        const { clinic, device } = caller(request);
        if (!inParts(request)) await journal.addSnapshot(clinic, body(request), device);
        else {
            const [envelope, list, ...rest] = parsed(readFrames, body(request));
            if (!list || rest.length) throw new Refused('Not a copy in parts', 400);
            await journal.addSnapshot(clinic, envelope, device, list);
        }
        return reply.status(201).send();
    });

    app.get('/v1/clinics/:clinic/snapshot', { onRequest }, async (request, reply) => {
        const { clinic } = caller(request);
        // Pages from before copies came in parts are not offered one: they go on from the entries.
        const snapshot = await journal.latestSnapshot(clinic, inParts(request));
        if (!snapshot) throw new Refused('No snapshot yet', 404);
        // A device with a copy of its own asks only for one that is well ahead of it.
        const newer = entryNumber(request, 'newer');
        const { envelope, list } = snapshot;
        if (newer && readHeader(envelope).n <= newer) throw new Refused('No newer snapshot', 404);
        return reply.type(OCTETS).send(inParts(request) ? framed(list ? [envelope, list] : [envelope]) : envelope);
    });

    const partName = (request: FastifyRequest) => {
        const { name } = request.params as { name: string };
        if (!PART_PATTERN.test(name)) throw new Refused('Not a part', 400);
        return name;
    };

    app.post('/v1/clinics/:clinic/parts/missing', { onRequest, bodyLimit: MAX_LIST_BYTES }, async (request, reply) => {
        const { clinic, device } = caller(request);
        const missing = await journal.missingParts(clinic, parsed(unpackNames, body(request)), device);
        return reply.type(OCTETS).send(Buffer.from(packNames(missing)));
    });

    /**
     * The other half of the key to what a device keeps. A device let in since the
     * copy this journal was restored from is unknown here, and must be able to
     * open its records to give the entries back: it is given its half as well,
     * which only the holder of the keys it names can ask for. A removed one is
     * not, and what it gets by naming another clinic or device is another half.
     * A clinic that was erased gives none, since nobody can say who was removed.
     */
    app.get('/v1/clinics/:clinic/half', async (request, reply) => {
        const auth = parseAuthorization(request.headers.authorization);
        const given = (request.query as Record<string, string | undefined>)['keys'] ?? '';
        const publicKeys = /^[A-Za-z0-9_-]+$/.test(given) ? fromBase64Url(given) : new Uint8Array(0);
        if (!auth || publicKeys.length !== DEVICE_KEY_BYTES) throw new Refused('Not a request for half of a key', 400);
        const { clinic: id } = request.params as { clinic: string };
        if (!ID_PATTERN.test(id)) throw new Refused('Not a clinic', 400);
        // One that cannot be read is an error, not a clinic that is unknown: it may have removed this device.
        const clinic = await journal.clinic(id);
        if (!clinic) throw new Refused('Not an approved device', 401);
        const listed = (map: Record<string, Uint8Array> = {}) => Object.prototype.hasOwnProperty.call(map, auth.device);
        // Also checks the clock and the signature, and says to a removed device that it is one.
        if (listed(clinic.devices.current) || listed(clinic.devices.former)) {
            await onRequest(request);
            if (!Buffer.from(clinic.devices.current[auth.device]).equals(publicKeys)) throw new Refused('Those are not the keys of this device', 400);
        } else {
            assertClock(auth.time);
            const { it } = await importRoster({ it: publicKeys });
            if (!await verifyRequest(it, { method: request.method, url: request.url, device: auth.device, time: auth.time }, auth.signature)) {
                throw new Refused('Not an approved device', 401);
            }
        }
        return reply.type(OCTETS).header('cache-control', 'no-store').send(Buffer.from(await journal.half(id, auth.device, publicKeys)));
    });

    app.get('/v1/clinics/:clinic/parts/:name', { onRequest }, async (request, reply) => {
        const contents = await journal.part(caller(request).clinic, partName(request));
        if (!contents) throw new Refused('No such part', 404);
        return reply.type(OCTETS).send(contents);
    });

    app.put('/v1/clinics/:clinic/parts/:name', { onRequest, bodyLimit: MAX_PART_BYTES }, async (request, reply) => {
        const { clinic, device } = caller(request);
        await journal.addPart(clinic, partName(request), body(request), device);
        return reply.status(201).send();
    });

    const fileName = (request: FastifyRequest) => {
        const { name } = request.params as { name: string };
        if (!FILE_NAME_PATTERN.test(name)) throw new Refused('Not a file name', 400);
        return name;
    };

    app.get('/v1/clinics/:clinic/files', { onRequest }, async (request, reply) => {
        const { clinic, device } = caller(request);
        return reply.header('cache-control', 'no-store').send({ files: await journal.listFiles(clinic, device) });
    });

    app.get('/v1/clinics/:clinic/files/:name', { onRequest }, async (request, reply) => {
        const contents = await journal.file(caller(request).clinic, fileName(request));
        // Nothing kept there yet is an ordinary answer, which a browser should not log as a fault.
        if (!contents) return reply.status(204).header('cache-control', 'no-store').send();
        return reply.type(OCTETS).header('cache-control', 'no-store').send(contents);
    });

    app.put('/v1/clinics/:clinic/files/:name', { onRequest, bodyLimit: MAX_FILE_BYTES }, async (request, reply) => {
        const { clinic, device } = caller(request);
        const version = String((request.query as Record<string, string | undefined>)['version'] ?? '');
        const outcome = await journal.putFile(clinic, fileName(request), body(request), version, device);
        return reply.status(outcome === 'stored' ? 201 : 409).send();
    });

    app.delete('/v1/clinics/:clinic/files/:name', { onRequest }, async (request, reply) => {
        const { clinic, device } = caller(request);
        await journal.removeFile(clinic, fileName(request), device);
        return reply.status(204).send();
    });

    // Held open: what the device missed, then each new entry as it is stored.
    app.get('/v1/clinics/:clinic/live', { onRequest }, async (request, reply) => {
        const { clinic, device } = caller(request);
        const from = after(request);
        if (clinic.listeners.size >= MAX_LISTENERS) throw new Refused('Too many connections for this organisation', 429);
        // Refused now, while a status can still be sent, if the saves it wants are gone.
        await journal.entriesAfter(clinic, from, 1);
        const { stream, send, started } = openStream(reply);
        // Listening before reading what was missed loses nothing; a device skips repeats.
        const stop = journal.listen(clinic, { device, send, drop: () => stream.destroy() });
        started(stop);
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

    // A device asks the clinic computer for something, and is held until it answers.
    app.post('/v1/clinics/:clinic/calls/:device', { onRequest, bodyLimit: MAX_CALL_BYTES }, async (request, reply) => {
        const { clinic, device } = caller(request);
        const envelope = body(request);
        // Watched from the start: the caller may leave while the call is checked.
        const left = new AbortController();
        if (reply.raw.destroyed) left.abort();
        else reply.raw.on('close', () => left.abort());
        const answer = await journal.placeCall(clinic, envelope, device, (request.params as { device: string }).device, left.signal);
        return reply.type(OCTETS).header('cache-control', 'no-store').send(Buffer.from(answer));
    });

    // Held open by the clinic computer: each call for it as it arrives. Apart
    // from `/live`, which devices already in use read as saves only.
    app.get('/v1/clinics/:clinic/calls', { onRequest }, async (request, reply) => {
        const { clinic, device } = caller(request);
        const { stream, send, started } = openStream(reply);
        started(clinic.calls.take(device, { send, end: () => stream.destroy() }));
    });

    app.post('/v1/clinics/:clinic/calls/:id/reply', { onRequest, bodyLimit: MAX_REPLY_BYTES }, async (request, reply) => {
        const { clinic, device } = caller(request);
        clinic.calls.answer(device, (request.params as { id: string }).id, body(request));
        return reply.status(201).send();
    });

    return app;
}

/** A reply that stays open and carries envelopes, with a sign of life while quiet. */
function openStream(reply: FastifyReply) {
    reply.hijack();
    const stream = reply.raw;
    stream.writeHead(200, { 'content-type': OCTETS, 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
    const send = (envelope: Uint8Array) => {
        if (stream.writableLength > MAX_BUFFERED) stream.destroy();
        else stream.write(frame(envelope));
    };
    /** Once whoever feeds the stream has `stop` to leave it. */
    const started = (stop: () => void) => {
        const heartbeat = setInterval(() => stream.write(new Uint8Array(4)), HEARTBEAT_MS);
        heartbeat.unref?.();
        stream.on('close', () => { stop(); clearInterval(heartbeat); });
        stream.write(new Uint8Array(4));
    };
    return { stream, send, started };
}

/** What a device sent, taken apart, or a refusal. */
function parsed<T>(read: (bytes: Uint8Array) => T, bytes: Uint8Array): T {
    try {
        return read(bytes);
    } catch {
        throw new Refused('The request is damaged', 400);
    }
}

/** `length` bytes written as base64url, or a refusal. */
function readValue(value: unknown, length: number): string {
    const fail = () => new Refused('Not a request to join', 400);
    if (typeof value !== 'string' || value.length > length * 2) throw fail();
    try {
        if (fromBase64Url(value).length !== length) throw fail();
    } catch {
        throw fail();
    }
    return value;
}

/** A new device's request, checked for shape. */
function readJoinRequest(body: any) {
    const { device, publicKeys, commitment } = body ?? {};
    if (typeof device !== 'string' || !STAFF_DEVICE_NAME.test(device)) throw new Refused('Not a request to join', 400);
    return { device, publicKeys: readValue(publicKeys, DEVICE_KEY_BYTES), commitment: readValue(commitment, COMMITMENT_BYTES) };
}

/** The body of a sign-up, checked for shape. */
function readSignUp(body: any) {
    const fail = () => new Refused('Not a clinic sign-up', 400);
    const bytes = (value: unknown, limit: number) => {
        if (typeof value !== 'string' || value.length > limit * 2) throw fail();
        try {
            const decoded = fromBase64Url(value);
            if (!decoded.length || decoded.length > limit) throw fail();
            return decoded;
        } catch {
            throw fail();
        }
    };
    const { clinic, devices, snapshot, recoveries } = body ?? {};
    if (typeof clinic !== 'string' || !ID_PATTERN.test(clinic)) throw fail();
    if (!devices || typeof devices !== 'object') throw fail();
    const entries = Object.entries(devices);
    if (!entries.length || entries.length > MAX_FIRST_DEVICES) throw fail();
    if (!Array.isArray(recoveries) || !recoveries.length || recoveries.length > RECOVERY_CODES) throw fail();
    return {
        clinic,
        devices: Object.fromEntries(entries.map(([id, key]) => {
            const decoded = bytes(key, DEVICE_KEY_BYTES);
            if (!ID_PATTERN.test(id) || decoded.length !== DEVICE_KEY_BYTES) throw fail();
            return [id, decoded];
        })),
        snapshot: Buffer.from(bytes(snapshot, MAX_SIGN_UP_BYTES)),
        recoveries: recoveries.map((one: any) => {
            if (typeof one?.device !== 'string' || !ID_PATTERN.test(one.device)) throw fail();
            if (typeof one.locator !== 'string' || !LOCATOR_PATTERN.test(one.locator)) throw fail();
            return { device: one.device, locator: one.locator, sealed: Buffer.from(bytes(one.sealed, MAX_RECOVERY_BYTES)) };
        })
    };
}
