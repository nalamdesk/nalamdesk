import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { concatBytes, sha256, sha256Hex, toBase64Url } from '../../shared/sealed/bytes';
import { EnvelopeHeader, NO_ENTRY, readHeader, seal } from '../../shared/sealed/envelope';
import { versionOf } from '../../shared/sealed/files';
import { BLOCK_BYTES, packNames, unpackNames } from '../../shared/sealed/parts';
import { follow } from '../../shared/sealed/history';
import { importClinicKey } from '../../shared/sealed/ticket';
import { frame, FrameReader, readFrames, signRequest } from '../../shared/sealed/wire';
import { createJournalServer } from './http';
import { Journal } from './journal';
import { readSettings } from './main';
import { JournalStore } from './store';

const subtle = globalThis.crypto.subtle;
const CLINIC = 'clinic-1';

let root: string;
let url: string;
let store: JournalStore;
let app: ReturnType<typeof createJournalServer>;
let key: CryptoKey;
const signers: Record<string, CryptoKey> = {};
const publicKeys: Record<string, Uint8Array> = {};

async function start() {
    app = createJournalServer(new Journal(new JournalStore(root), 300));
    url = await app.listen({ port: 0, host: '127.0.0.1' });
}

beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'journal-'));
    key = await importClinicKey(globalThis.crypto.getRandomValues(new Uint8Array(32)));
    for (const device of ['desk', 'doctor']) {
        const pair = await subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair;
        signers[device] = pair.privateKey;
        // A signing key, then a receiving key that the service never uses.
        publicKeys[device] = new Uint8Array([...new Uint8Array(await subtle.exportKey('raw', pair.publicKey)), ...new Uint8Array(32)]);
    }
    store = new JournalStore(root);
    await store.createClinic(CLINIC, publicKeys);
    await start();
});

afterEach(async () => {
    await app.close();
    await fs.rm(root, { recursive: true, force: true });
});

async function call(device: string, method: string, target: string, body?: Uint8Array, signal?: AbortSignal,
    time = Math.floor(Date.now() / 1000), signer = signers[device]) {
    const pathname = `/v1/clinics/${CLINIC}/${target}`;
    return fetch(url + pathname, {
        method, signal, body: body as BodyInit | undefined,
        headers: {
            authorization: await signRequest(signer, { method, url: pathname, device, time }),
            ...(body ? { 'content-type': 'application/octet-stream' } : {})
        }
    });
}

const entry = (device: string, n: number, p: string, over: Partial<EnvelopeHeader> = {}, signer = signers[device]) =>
    seal(key, signer, { v: 1, c: CLINIC, k: 'entry', n, p, d: device, e: 0, ...over }, new TextEncoder().encode(`save ${n}`));
const post = (device: string, envelope: Uint8Array, after: number) => call(device, 'POST', `entries?after=${after}`, envelope);
const frames = async (response: Response) => readFrames(new Uint8Array(await response.arrayBuffer()));
const numbers = (envelopes: Uint8Array[]) => envelopes.map((e) => readHeader(e).n);
/** The head of a history that holds only `first`. */
const headAfter = async (first: Uint8Array) => (await follow({ n: 0, head: NO_ENTRY }, first)).head;

describe('the pages\' headers', () => {
    it('let the code that holds the records call NalamDesk Cloud, and no page', async () => {
        const web = path.join(root, 'web');
        await fs.mkdir(path.join(web, 'screens'), { recursive: true });
        for (const file of ['records.worker.js', 'app.html', 'screens/index.html']) await fs.writeFile(path.join(web, file), '');
        const { cloud } = readSettings({ NALAMDESK_SEALED_RECORDS: '1', NALAMDESK_SEALED_DATA: root,
            NALAMDESK_RELAY_URL: 'https://abdm-sandbox.example.in/', NALAMDESK_BOOKING_API_URL: '', NALAMDESK_MAILBOX_URL: 'https://mail.example.in' });
        expect(cloud).toEqual(['https://abdm-sandbox.example.in', 'https://mail.example.in']);
        const policy = async (options: { cloud?: string[] }, file: string) => {
            const server = createJournalServer(new Journal(new JournalStore(root), 300), { webRoot: web, ...options });
            const answer = await server.inject(file);
            await server.close();
            expect(answer.statusCode).toBe(200);
            return answer.headers['content-security-policy'];
        };
        expect(await policy({ cloud }, '/records.worker.js')).toMatch(/; connect-src 'self' https:\/\/abdm-sandbox\.example\.in https:\/\/mail\.example\.in$/);
        for (const file of ['/app.html', '/screens/index.html']) expect(await policy({ cloud }, file)).not.toContain('connect-src');
        expect(await policy({}, '/records.worker.js')).not.toContain('connect-src');
    });
});

describe('sealed journal', () => {
    it('stores entries in one order and gives back what a device missed', async () => {
        const first = await entry('desk', 1, NO_ENTRY);
        expect((await post('desk', first, 0)).status).toBe(201);
        expect((await post('desk', first, 0)).status).toBe(201); // a retry

        const late = await entry('doctor', 1, NO_ENTRY);
        const refused = await post('doctor', late, 0);
        expect(refused.status).toBe(409);
        expect(await frames(refused)).toEqual([first]);

        const second = await entry('doctor', 2, await headAfter(first));
        expect((await post('doctor', second, 1)).status).toBe(201);
        expect(numbers(await frames(await call('desk', 'GET', 'entries?after=0')))).toEqual([1, 2]);
        expect(await frames(await call('desk', 'GET', 'entries?after=2'))).toEqual([]);
    });

    it('gives one of two saves made at the same moment the number', async () => {
        const both = await Promise.all(['desk', 'doctor'].map(async (device) => post(device, await entry(device, 1, NO_ENTRY), 0)));
        expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    });

    it('refuses what no approved device signed, or what does not follow', async () => {
        const stranger = (await subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair).privateKey;
        expect((await post('desk', await entry('desk', 1, NO_ENTRY, {}, stranger), 0)).status).toBe(400);
        expect((await post('desk', await entry('desk', 1, NO_ENTRY, { c: 'clinic-2' }), 0)).status).toBe(400);
        expect((await post('desk', await entry('doctor', 1, NO_ENTRY), 0)).status).toBe(400);
        expect((await post('desk', new Uint8Array([1, 2, 3]), 0)).status).toBe(400);
        expect((await post('desk', await entry('desk', 2, NO_ENTRY), 0)).status).toBe(409);
        expect((await post('desk', await entry('desk', 1, 'a'.repeat(64)), 0)).status).toBe(409);
        expect(await store.lastEntry(CLINIC)).toBe(0);
    });

    it('answers only signed requests from approved devices', async () => {
        expect((await fetch(`${url}/v1/clinics/${CLINIC}/entries`)).status).toBe(401);
        expect((await call('desk', 'GET', 'entries', undefined, undefined, undefined, signers['doctor'])).status).toBe(401);
        const unknown = await fetch(`${url}/v1/clinics/nowhere/entries`, {
            headers: { authorization: await signRequest(signers['desk'], { method: 'GET', url: '/v1/clinics/nowhere/entries', device: 'desk', time: Math.floor(Date.now() / 1000) }) }
        });
        expect(unknown.status).toBe(401);
        const stale = await call('desk', 'GET', 'entries', undefined, undefined, 1000);
        expect(stale.status).toBe(401);
        expect((await stale.json()).error).toMatch(/^Clock \d+$/);
    });

    it('turns a stranger away before reading what they send', async () => {
        // A body the service cannot read would get 415 if it were read first.
        const response = await fetch(`${url}/v1/clinics/${CLINIC}/snapshot`, {
            method: 'PUT', headers: { 'content-type': 'text/x-unknown' }, body: 'x'.repeat(1000)
        });
        expect(response.status).toBe(401);
    });

    it('sends new entries to a listening device', async () => {
        const first = await entry('desk', 1, NO_ENTRY);
        await post('desk', first, 0);
        const stop = new AbortController();
        const live = (await call('doctor', 'GET', 'live?after=0', undefined, stop.signal)).body!.getReader();
        const reader = new FrameReader();
        const seen: number[] = [];
        const until = async (count: number) => {
            while (seen.length < count) seen.push(...numbers(reader.push((await live.read()).value!)));
        };
        await until(1);
        await post('desk', await entry('desk', 2, await headAfter(first)), 1);
        await until(2);
        expect(seen).toEqual([1, 2]);
        stop.abort();
    });

    it('lets a device that lost a race save next, and only for a while', async () => {
        const first = await entry('desk', 1, NO_ENTRY);
        await post('desk', first, 0);
        expect(numbers(await frames(await call('doctor', 'POST', 'turn?after=0')))).toEqual([1]);
        const second = await entry('desk', 2, await headAfter(first));
        expect((await post('desk', second, 1)).status).toBe(409);
        const waiting = call('desk', 'POST', 'turn?after=1'); // the doctor's turn runs out
        expect((await waiting).status).toBe(200);
        expect((await post('desk', second, 1)).status).toBe(201);
    });

    it('gives the hashes of the entries, to approved devices only', async () => {
        const first = await entry('desk', 1, NO_ENTRY);
        await post('desk', first, 0);
        const chain = async (after: number) => new Uint8Array(await (await call('doctor', 'GET', `chain?after=${after}`)).arrayBuffer());
        expect(await chain(0)).toEqual(new Uint8Array([0, ...await sha256(first)]));
        expect(await chain(1)).toHaveLength(0);
        expect((await fetch(`${url}/v1/clinics/${CLINIC}/chain?after=0`)).status).toBe(401);
    });

    it('follows the changes of devices that are signed into the history', async () => {
        const stranger = await subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair;
        const key64 = toBase64Url(new Uint8Array([...new Uint8Array(await subtle.exportKey('raw', stranger.publicKey)), ...new Uint8Array(32)]));
        // A device cannot remove itself, nor add an id that is taken.
        expect((await post('desk', await entry('desk', 1, NO_ENTRY, { r: { remove: 'desk' } }), 0)).status).toBe(400);
        expect((await post('desk', await entry('desk', 1, NO_ENTRY, { r: { add: ['doctor', key64] } }), 0)).status).toBe(400);

        const first = await entry('desk', 1, NO_ENTRY, { r: { remove: 'doctor' } });
        expect((await post('desk', first, 0)).status).toBe(201);
        expect((await call('doctor', 'GET', 'entries?after=0')).status).toBe(403);
        // What follows a removal is sealed with the next key.
        const after = await headAfter(first);
        expect((await post('desk', await entry('desk', 2, after), 1)).status).toBe(400);
        expect((await post('desk', await entry('desk', 2, after, { e: 1 }), 1)).status).toBe(201);
        await app.close();
        await start(); // the removal is read back from the entries
        expect((await call('doctor', 'GET', 'entries?after=0')).status).toBe(403);
        expect((await call('desk', 'GET', 'entries?after=0')).status).toBe(200);
    });

    it('ends the live stream of a device as it is removed, without sending it more', async () => {
        const stream = (await call('doctor', 'GET', 'live?after=0')).body!.getReader();
        await stream.read(); // the stream's first, empty frame
        expect((await post('desk', await entry('desk', 1, NO_ENTRY, { r: { remove: 'doctor' } }), 0)).status).toBe(201);
        const received: number[] = [];
        const reader = new FrameReader();
        try {
            for (;;) {
                const { done, value } = await stream.read();
                if (done) break;
                received.push(...numbers(reader.push(value)));
            }
        } catch {
            // Cut off rather than closed.
        }
        expect(received).toEqual([]);
    });

    it('takes snapshots only of its own history', async () => {
        const first = await entry('desk', 1, NO_ENTRY);
        await post('desk', first, 0);
        const snapshot = (n: number, p: string) => seal(key, signers['desk'],
            { v: 1, c: CLINIC, k: 'snapshot', n, p, d: 'desk', e: 0, size: 4 }, new Uint8Array(4));
        expect((await call('desk', 'GET', 'snapshot')).status).toBe(404);
        expect((await call('desk', 'PUT', 'snapshot', await snapshot(2, 'a'.repeat(64)))).status).toBe(409);
        expect((await call('desk', 'PUT', 'snapshot', await snapshot(1, 'a'.repeat(64)))).status).toBe(409);
        const good = await snapshot(1, await headAfter(first));
        expect((await call('desk', 'PUT', 'snapshot', good)).status).toBe(201);
        expect((await call('desk', 'PUT', 'snapshot', await snapshot(0, NO_ENTRY))).status).toBe(201);
        expect(new Uint8Array(await (await call('doctor', 'GET', 'snapshot')).arrayBuffer())).toEqual(good);
        expect((await call('doctor', 'GET', 'snapshot?newer=1')).status).toBe(404);
    });

    it('carries on from disk after a restart', async () => {
        const first = await entry('desk', 1, NO_ENTRY);
        await post('desk', first, 0);
        await app.close();
        await start();
        expect((await post('desk', await entry('desk', 2, await headAfter(first)), 1)).status).toBe(201);
        expect(await store.lastEntry(CLINIC)).toBe(2);
        expect(await fs.readdir(path.join(root, CLINIC, 'entries'))).toEqual(['000000000001', '000000000002']);
    });

    it('never replaces what is stored', async () => {
        expect(await store.addEntry(CLINIC, 1, new Uint8Array([1]))).toBe(true);
        expect(await store.addEntry(CLINIC, 1, new Uint8Array([2]))).toBe(false);
        expect([...await store.entry(CLINIC, 1)]).toEqual([1]);
        await expect(store.createClinic(CLINIC, publicKeys)).rejects.toThrow('already exists');
        await expect(store.createClinic('../up', publicKeys)).rejects.toThrow('Not a clinic id');
    });

    it('does not start unless switched on', () => {
        expect(() => readSettings({})).toThrow('switched off');
        expect(() => readSettings({ NALAMDESK_SEALED_RECORDS: '1' })).toThrow('NALAMDESK_SEALED_DATA');
        expect(readSettings({ NALAMDESK_SEALED_RECORDS: '1', NALAMDESK_SEALED_DATA: '/x' })).toEqual({
            cloud: [], data: '/x', port: 3900, host: '127.0.0.1', webRoot: undefined, clinicBytes: 1024 ** 3, perMinute: 3000
        });
        expect(() => readSettings({ NALAMDESK_SEALED_RECORDS: '1', NALAMDESK_SEALED_DATA: '/x', NALAMDESK_SEALED_CLINIC_BYTES: 'lots' }))
            .toThrow('whole number');
    });

    it('sends the bare address to the sign-in page, with its invitation', async () => {
        await app.close();
        app = createJournalServer(new Journal(new JournalStore(root), 300), { webRoot: root });
        url = await app.listen({ port: 0, host: '127.0.0.1' });
        for (const [asked, sent] of [['/', '/app.html'], ['/?invite=abc', '/app.html?invite=abc']]) {
            const answer = await fetch(`${url}${asked}`, { redirect: 'manual' });
            expect([answer.status, answer.headers.get('location')]).toEqual([302, sent]);
        }
    });

    it('stops a clinic whose saves fill its space, and keeps what it has', async () => {
        const first = await entry('desk', 1, NO_ENTRY);
        await app.close();
        app = createJournalServer(new Journal(new JournalStore(root), 300, undefined, first.length + 10));
        url = await app.listen({ port: 0, host: '127.0.0.1' });
        expect((await post('desk', first, 0)).status).toBe(201);
        const second = await entry('desk', 2, await headAfter(first));
        expect((await post('desk', second, 1)).status).toBe(507);
        expect(await store.lastEntry(CLINIC)).toBe(1);
        // A retry of what is already stored still succeeds.
        expect((await post('desk', first, 0)).status).toBe(201);
        // The space is counted again from disk after a restart.
        await app.close();
        app = createJournalServer(new Journal(new JournalStore(root), 300, undefined, first.length + 10));
        url = await app.listen({ port: 0, host: '127.0.0.1' });
        expect((await post('desk', second, 1)).status).toBe(507);
    });

    it('slows a clinic that asks too much, without counting strangers against it', async () => {
        await app.close();
        let time = 60_000 * 1000;
        app = createJournalServer(new Journal(new JournalStore(root), 300), { perMinute: 2, now: () => time });
        url = await app.listen({ port: 0, host: '127.0.0.1' });
        const ask = () => call('desk', 'GET', 'entries?after=0', undefined, undefined, Math.floor(time / 1000));
        const stranger = () => fetch(`${url}/v1/clinics/${CLINIC}/entries`);
        for (let i = 0; i < 5; i++) expect((await stranger()).status).toBe(401);
        expect((await ask()).status).toBe(200);
        expect((await ask()).status).toBe(200);
        expect((await ask()).status).toBe(429);
        time += 60_000;
        expect((await ask()).status).toBe(200);
    });

    it('says whether it can still write', async () => {
        const healthy = await fetch(`${url}/healthz`);
        expect([healthy.status, await healthy.json()]).toEqual([200, { ok: true }]);
        await fs.rm(root, { recursive: true, force: true });
        expect((await fetch(`${url}/healthz`)).status).toBe(503);
        await fs.mkdir(root);
    });

    it('takes back an invitation nobody has used', async () => {
        const invite = await store.createInvite();
        expect(await store.cancelInvite(invite)).toBe(true);
        expect(await store.hasInvite(invite)).toBe(false);
        expect(await store.cancelInvite(invite)).toBe(false);
        const used = await store.createInvite();
        await store.claimInvite(used, 'clinic-2');
        expect(await store.cancelInvite(used)).toBe(false);
    });

    it('lets only one of a sign-up and a cancel have an invitation', async () => {
        for (let round = 0; round < 10; round++) {
            const invite = await store.createInvite();
            const [claimed, cancelled] = await Promise.all([store.claimInvite(invite, `raced-${round}`), store.cancelInvite(invite)]);
            expect(claimed && cancelled).toBe(false);
            expect(claimed || cancelled).toBe(true);
        }
    });

    it('gives a clinic one Organisation ID, however many ask at once', async () => {
        await store.createClinic('clinic-new', {});
        const ids = await Promise.all(Array.from({ length: 8 }, () => store.organisationOf('clinic-new')));
        expect(new Set(ids).size).toBe(1);
        expect(await fs.readdir(path.join(root, '.organisations'))).toEqual([ids[0]]);
    });

    it('removes a clinic and its recovery for good, and no other', async () => {
        await store.createClinic('clinic-gone', {});
        await store.createClinic('clinic-stays', {});
        const [gone, stays] = ['A'.repeat(22), 'B'.repeat(22)];
        await store.keepRecovery('clinic-gone', 'recovery-1', gone, new Uint8Array([1]));
        await store.keepRecovery('clinic-stays', 'recovery-2', stays, new Uint8Array([2]));
        const [theirs, others] = [await store.organisationOf('clinic-gone'), await store.organisationOf('clinic-stays')];
        expect(await store.eraseClinic('clinic-gone')).toEqual(
            { found: true, gone: [`.recovery/${gone}`, `.organisations/${theirs}`, 'clinic-gone/'] });
        expect(await store.recovery(gone)).toBeNull();
        expect(await store.clinicWith(theirs)).toBeNull();
        expect(await store.clinicWith(others)).toBe('clinic-stays');
        expect(await store.recovery(stays)).not.toBeNull();
        expect(await fs.readdir(root)).not.toContain('clinic-gone');
        expect(await fs.readdir(root)).toContain('clinic-stays');
        expect(await store.eraseClinic('clinic-gone')).toEqual({ found: false, gone: ['clinic-gone/'] });
        for (const wrong of ['', '.', '..', '.recovery', 'clinic-stays/..', 'clinic-x/../.recovery', 'a/b', 'clinic-a\\b']) {
            await expect(store.eraseClinic(wrong), wrong).rejects.toThrow('Not a clinic id');
        }
        expect(await store.recovery(stays)).not.toBeNull();
        expect(await fs.readdir(root)).toContain('clinic-stays');
    });
});

describe('the service\'s half of the key to what a device keeps', () => {
    const half = (device: string, keys = publicKeys[device], signer = signers[device]) =>
        call(device, 'GET', `half?keys=${toBase64Url(keys)}`, undefined, undefined, undefined, signer);
    const given = async (response: Response) => {
        expect(response.status).toBe(200);
        return toBase64Url(new Uint8Array(await response.arrayBuffer()));
    };

    it('is the same each time, also after a restart, and another one for each device', async () => {
        const desk = await given(await half('desk'));
        expect(desk).toHaveLength(43);
        expect(await given(await half('doctor'))).not.toBe(desk);
        await app.close();
        await start();
        expect(await given(await half('desk'))).toBe(desk);
    });

    it('is given to nobody else, and no longer once the device is removed', async () => {
        expect((await half('desk', publicKeys['desk'], signers['doctor'])).status).toBe(401);
        expect((await half('desk', publicKeys['doctor'], signers['doctor'])).status).toBe(401);
        expect((await half('desk', publicKeys['doctor'])).status).toBe(400);
        expect((await fetch(`${url}/v1/clinics/${CLINIC}/half?keys=${toBase64Url(publicKeys['desk'])}`)).status).toBe(400);
        const before = await given(await half('doctor'));
        expect((await post('desk', await entry('desk', 1, NO_ENTRY, { r: { remove: 'doctor' } }), 0)).status).toBe(201);
        const refused = await half('doctor');
        expect([refused.status, (await refused.json()).error]).toEqual([403, 'This device was removed from the organisation']);
        // Nor under a clinic that never heard of it: that is another half, or none.
        await new JournalStore(root).createClinic('clinic-other', { desk: publicKeys['desk'] });
        const under = async (clinic: string) => {
            const target = `/v1/clinics/${clinic}/half?keys=${toBase64Url(publicKeys['doctor'])}`;
            return fetch(`${url}${target}`, { headers: { authorization: await signRequest(signers['doctor'],
                { method: 'GET', url: target, device: 'doctor', time: Math.floor(Date.now() / 1000) }) } });
        };
        expect(await given(await under('clinic-other'))).not.toBe(before);
        expect((await under('clinic-of-nobody')).status).toBe(401);
        // Nor under another name.
        signers['other'] = signers['doctor'];
        expect(await given(await half('other', publicKeys['doctor']))).not.toBe(before);
    });

    it('is not given while the clinic cannot be read, since it may have removed the device', async () => {
        await app.close();
        const list = path.join(root, CLINIC, 'clinic.json');
        const contents = await fs.readFile(list);
        await fs.writeFile(list, 'not a list');
        await start();
        expect((await half('desk')).status).toBe(500);
        await fs.writeFile(list, contents);
        expect((await half('desk')).status).toBe(200);
    });

    it('is given to a device let in after the copy the journal was restored from', async () => {
        const pair = await subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair;
        const keys = new Uint8Array([...new Uint8Array(await subtle.exportKey('raw', pair.publicKey)), ...new Uint8Array(32)]);
        expect(await given(await half('later', keys, pair.privateKey))).toHaveLength(43);
        expect((await half('later', keys, signers['desk'])).status).toBe(401);
    });
});

describe('copies of the records in parts', () => {
    const [ONE, TWO, THREE] = ['1', '2', '3'].map((digit) => digit.repeat(32));
    const contents = new Uint8Array([1, 2, 3]);
    const put = (name: string, device = 'desk') => call(device, 'PUT', `parts/${name}`, contents);
    /** Each copy is of the start of the history, or of its first entry. */
    async function copyOf(names: string[], over: Partial<EnvelopeHeader> = {}) {
        const list = packNames(names);
        return concatBytes([frame(await seal(key, signers['desk'], {
            v: 1, c: CLINIC, k: 'snapshot', n: 0, p: NO_ENTRY, d: 'desk', e: 0, size: names.length * BLOCK_BYTES, parts: await sha256Hex(list), ...over
        }, new Uint8Array(0))), frame(list)]);
    }
    const publish = async (names: string[], over: Partial<EnvelopeHeader> = {}) => call('desk', 'PUT', 'snapshot?parts=1', await copyOf(names, over));
    const partsOf = async (response: Response) => unpackNames((await frames(response))[1]);

    it('are taken once every part is there, and handed out with their list', async () => {
        const missing = await call('desk', 'POST', 'parts/missing', packNames([ONE, TWO]));
        expect(unpackNames(new Uint8Array(await missing.arrayBuffer()))).toEqual([ONE, TWO]);
        await put(ONE);
        expect((await publish([ONE, TWO])).status).toBe(409);
        await put(TWO);
        expect((await put(TWO, 'doctor')).status).toBe(201);
        expect((await publish([ONE, TWO])).status).toBe(201);

        expect(await partsOf(await call('doctor', 'GET', 'snapshot?parts=1'))).toEqual([ONE, TWO]);
        expect(new Uint8Array(await (await call('doctor', 'GET', `parts/${ONE}`)).arrayBuffer())).toEqual(contents);
        expect((await call('doctor', 'GET', `parts/${THREE}`)).status).toBe(404);
        // A page from before there were parts goes on without one.
        expect((await call('doctor', 'GET', 'snapshot')).status).toBe(404);
    });

    it('are refused with a list other than the one signed', async () => {
        await Promise.all([ONE, TWO, THREE].map((name) => put(name)));
        const [envelope] = readFrames(await copyOf([ONE, TWO]));
        const send = (...pieces: Uint8Array[]) => call('desk', 'PUT', 'snapshot?parts=1', concatBytes(pieces.map(frame)));
        expect((await send(envelope, packNames([ONE, THREE]))).status).toBe(400);
        expect((await send(envelope)).status).toBe(400);
        expect((await call('desk', 'PUT', 'snapshot', envelope)).status).toBe(400);
        expect((await publish([ONE, TWO], { size: BLOCK_BYTES })).status).toBe(400);
        for (const name of ['..%2F000000000000', 'index', ONE.slice(1)]) expect((await put(name)).status, name).toBe(400);
        expect((await call('desk', 'POST', 'parts/missing', new Uint8Array(5))).status).toBe(400);
    });

    it('fall back to the one before when a restored disk lacks a part', async () => {
        const first = await entry('desk', 1, NO_ENTRY);
        await post('desk', first, 0);
        await Promise.all([ONE, TWO].map((name) => put(name)));
        await publish([ONE]);
        await publish([ONE, TWO], { n: 1, p: await headAfter(first) });
        expect(await partsOf(await call('desk', 'GET', 'snapshot?parts=1'))).toEqual([ONE, TWO]);
        await fs.rm(path.join(root, CLINIC, 'snapshots', 'parts', TWO));
        expect(await partsOf(await call('desk', 'GET', 'snapshot?parts=1'))).toEqual([ONE]);
    });

    it('lose the parts that no copy names, a day after they were last asked about', async () => {
        await Promise.all([ONE, TWO, THREE].map((name) => put(name)));
        await publish([ONE]);
        const kept = () => fs.readdir(path.join(root, CLINIC, 'snapshots', 'parts'));
        const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
        for (const name of [ONE, TWO, THREE]) await fs.utimes(path.join(root, CLINIC, 'snapshots', 'parts', name), old, old);
        await call('desk', 'POST', 'parts/missing', packNames([TWO]));
        await store.tidyParts(CLINIC);
        expect((await kept()).sort()).toEqual([ONE, TWO]);
    });

    it('take no more than their space, which the saves do not share', async () => {
        const small = new Journal(new JournalStore(root), 300, undefined, undefined, undefined, 5);
        const clinic = (await small.clinic(CLINIC))!;
        await small.addPart(clinic, ONE, contents, 'desk');
        await small.addPart(clinic, ONE, contents.slice(0, 2), 'desk');
        await expect(small.addPart(clinic, TWO, contents, 'desk')).rejects.toMatchObject({ status: 507 });
        await expect(small.addPart(clinic, TWO, contents.slice(0, 1), 'removed')).rejects.toMatchObject({ status: 403 });
    });
});

describe('files the devices keep on the service', () => {
    const NAME = 'a'.repeat(32);
    const bytes = (text: string) => new TextEncoder().encode(text);
    const put = (device: string, name: string, contents: Uint8Array, version: string) => call(device, 'PUT', `files/${name}?version=${version}`, contents);

    it('are changed only by a device that has seen what is there, and removed for good', async () => {
        expect((await call('desk', 'GET', 'files/index')).status).toBe(204);
        expect((await put('desk', 'index', bytes('one'), 'none')).status).toBe(201);
        expect((await put('doctor', 'index', bytes('two'), 'none')).status).toBe(409);
        const read = new Uint8Array(await (await call('doctor', 'GET', 'files/index')).arrayBuffer());
        expect(read).toEqual(bytes('one'));
        const both = await Promise.all(['two', 'three'].map(async (text) => put('doctor', 'index', bytes(text), await versionOf(read))));
        expect(both.map(({ status }) => status).sort()).toEqual([201, 409]);

        expect((await put('desk', NAME, bytes('sealed'), 'none')).status).toBe(201);
        const { files } = await (await call('desk', 'GET', 'files')).json();
        expect(files.map((file: { name: string }) => file.name).sort()).toEqual([NAME, 'index']);
        expect(files[0].ageMs).toBeLessThan(60_000);
        expect((await call('doctor', 'DELETE', `files/${NAME}`)).status).toBe(204);
        expect((await call('doctor', 'DELETE', `files/${NAME}`)).status).toBe(204);
        expect(await fs.readdir(path.join(root, CLINIC, 'files'))).toEqual(['index']);
    });

    it('take no other name, no stranger and no more than their space', async () => {
        for (const name of ['clinic.json', '..%2Fclinic.json', 'A'.repeat(32), `${NAME}.tmp`]) {
            for (const method of ['GET', 'PUT', 'DELETE']) {
                expect((await call('desk', method, `files/${name}`, method === 'PUT' ? bytes('x') : undefined)).status, `${method} ${name}`).toBe(400);
            }
        }
        expect((await call('desk', 'GET', 'files/index', undefined, undefined, undefined, signers['doctor'])).status).toBe(401);
        const small = new Journal(new JournalStore(root), 300, undefined, undefined, 10);
        const clinic = (await small.clinic(CLINIC))!;
        expect(await small.putFile(clinic, NAME, bytes('12345678'), 'none', 'desk')).toBe('stored');
        await expect(small.putFile(clinic, 'index', bytes('123'), 'none', 'desk')).rejects.toMatchObject({ status: 507 });
        // What it replaces does not count.
        expect(await small.putFile(clinic, NAME, bytes('1234567890'), await versionOf(bytes('12345678')), 'desk')).toBe('stored');
        await expect(small.putFile(clinic, 'index', bytes('1'), 'none', 'removed')).rejects.toMatchObject({ status: 403 });
    });

    it('go with the clinic, and what a crash left half written goes with the next look', async () => {
        await put('desk', 'index', bytes('one'), 'none');
        await fs.writeFile(path.join(root, CLINIC, 'files', `${NAME}.half.tmp`), 'x');
        expect((await (await call('desk', 'GET', 'files')).json()).files).toHaveLength(1);
        expect(await fs.readdir(path.join(root, CLINIC, 'files'))).toEqual(['index']);
        await store.eraseClinic(CLINIC);
        await expect(fs.access(path.join(root, CLINIC))).rejects.toThrow();
    });
});
