import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { CallHeader, MAX_CALL_BYTES, sealCall } from '../../shared/sealed/calls';
import { NO_ENTRY, seal } from '../../shared/sealed/envelope';
import { importClinicKey } from '../../shared/sealed/ticket';
import { FrameReader, signRequest } from '../../shared/sealed/wire';
import { Calls } from './calls';
import { createJournalServer } from './http';
import { Journal } from './journal';
import { JournalStore } from './store';

const subtle = globalThis.crypto.subtle;
const CLINIC = 'clinic-1';
const DEVICES = ['phone', 'tablet', 'computer'];

let root: string;
let url: string;
let app: ReturnType<typeof createJournalServer>;
const signers: Record<string, CryptoKey> = {};
const publicKeys: Record<string, Uint8Array> = {};
const streams: AbortController[] = [];

beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'calls-'));
    for (const device of DEVICES) {
        const signing = await subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair;
        const box = await subtle.generateKey('X25519', true, ['deriveBits']) as CryptoKeyPair;
        signers[device] = signing.privateKey;
        publicKeys[device] = new Uint8Array([
            ...new Uint8Array(await subtle.exportKey('raw', signing.publicKey)),
            ...new Uint8Array(await subtle.exportKey('raw', box.publicKey))
        ]);
    }
    const store = new JournalStore(root);
    await store.createClinic(CLINIC, publicKeys);
    app = createJournalServer(new Journal(store, 300, 1500));
    url = await app.listen({ port: 0, host: '127.0.0.1' });
});

afterEach(async () => {
    streams.splice(0).forEach((stream) => stream.abort());
    await app.close();
    await fs.rm(root, { recursive: true, force: true });
});

async function request(device: string, method: string, target: string, body?: Uint8Array, signal?: AbortSignal) {
    const pathname = `/v1/clinics/${CLINIC}/${target}`;
    const time = Math.floor(Date.now() / 1000);
    return fetch(url + pathname, {
        method, signal, body: body as BodyInit | undefined,
        headers: {
            authorization: await signRequest(signers[device], { method, url: pathname, device, time }),
            ...(body ? { 'content-type': 'application/octet-stream' } : {})
        }
    });
}

async function call(from: string, to: string, over: Partial<CallHeader> = {}, signer = signers[from]) {
    const id = Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(16))).toString('base64url');
    const header: CallHeader = { v: 1, c: CLINIC, from, to, id, t: Math.floor(Date.now() / 1000), n: 0, ...over };
    const { envelope } = await sealCall(header, { actor: { userId: 1, facilityId: 1 }, method: 'ping', args: [] }, publicKeys[to], signer);
    return { id: header.id, envelope };
}

/** Opens the calls stream of `device`; `next` resolves with the next call on it. */
async function connect(device: string) {
    const stop = new AbortController();
    streams.push(stop);
    const reader = (await request(device, 'GET', 'calls', undefined, stop.signal)).body!.getReader();
    const frames = new FrameReader();
    // The first read says the stream is open; it may already carry a call.
    const queue: Uint8Array[] = frames.push((await reader.read()).value!).filter((frame) => frame.length);
    return {
        async next(): Promise<Uint8Array | null> {
            while (!queue.length) {
                const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }));
                if (done) return null;
                queue.push(...frames.push(value!));
            }
            return queue.shift()!;
        }
    };
}

const post = (from: string, to: string, envelope: Uint8Array) => request(from, 'POST', `calls/${to}`, envelope);
const reply = (device: string, id: string, body = new Uint8Array([1, 2, 3])) => request(device, 'POST', `calls/${id}/reply`, body);
const bytes = async (response: Response) => new Uint8Array(await response.arrayBuffer());

describe('calls through the sealed journal', () => {
    it('hands a call to the device it is for and returns that device\'s reply', async () => {
        const computer = await connect('computer');
        const { id, envelope } = await call('phone', 'computer');
        const waiting = post('phone', 'computer', envelope);
        expect(await computer.next()).toEqual(envelope);
        expect((await reply('computer', id)).status).toBe(201);
        const answered = await waiting;
        expect(answered.status).toBe(200);
        expect(await bytes(answered)).toEqual(new Uint8Array([1, 2, 3]));
        // Nothing of the call or its reply was written.
        const written = await fs.readdir(root, { recursive: true });
        for (const name of written) {
            const file = path.join(root, String(name));
            if ((await fs.stat(file)).isFile()) expect((await fs.readFile(file)).includes('NDC1')).toBe(false);
        }
    });

    it('says at once that a device with no stream is not connected', async () => {
        expect((await post('phone', 'computer', (await call('phone', 'computer')).envelope)).status).toBe(503);
    });

    it('takes a call only from the device that signed it, for the device it names', async () => {
        await connect('computer');
        const mine = (await call('phone', 'computer')).envelope;
        expect((await post('tablet', 'computer', mine)).status).toBe(400);
        expect((await post('phone', 'tablet', mine)).status).toBe(400);
        expect((await post('phone', 'computer', (await call('phone', 'computer', {}, signers['tablet'])).envelope)).status).toBe(400);
        expect((await post('phone', 'computer', (await call('phone', 'computer', { c: 'clinic-2' })).envelope)).status).toBe(400);
        expect((await post('phone', 'computer', new Uint8Array([1, 2, 3]))).status).toBe(400);
        expect((await fetch(`${url}/v1/clinics/${CLINIC}/calls`)).status).toBe(401);
        // Not over a socket: the server refuses a body this size while it is still
        // being sent, which Windows reports to the sender as a reset connection.
        const target = `/v1/clinics/${CLINIC}/calls/computer`;
        const oversized = await app.inject({
            method: 'POST', url: target, payload: Buffer.alloc(MAX_CALL_BYTES + 1),
            headers: {
                authorization: await signRequest(signers['phone'], { method: 'POST', url: target, device: 'phone', time: Math.floor(Date.now() / 1000) }),
                'content-type': 'application/octet-stream'
            }
        });
        expect(oversized.statusCode).toBe(413);
    });

    it('gives a call still waiting to the stream that replaces the one it went down', async () => {
        const first = await connect('computer');
        const { id, envelope } = await call('phone', 'computer');
        const waiting = post('phone', 'computer', envelope);
        expect(await first.next()).toEqual(envelope);
        const second = await connect('computer');
        expect(await second.next()).toEqual(envelope);
        expect((await reply('computer', id)).status).toBe(201);
        expect((await waiting).status).toBe(200);
    });

    it('hands on nothing from a caller who has already left', async () => {
        const calls = new Calls(1000);
        const send = vi.fn();
        calls.take('computer', { send, end: () => undefined });
        const left = AbortSignal.abort();
        expect(() => calls.place({ v: 1, c: CLINIC, from: 'phone', to: 'computer', id: 'x', t: 0, n: 0 }, new Uint8Array(1), left))
            .toThrow('stopped waiting');
        expect(send).not.toHaveBeenCalled();
    });

    it('takes a reply only from the device the call was sent to', async () => {
        const computer = await connect('computer');
        const { id, envelope } = await call('phone', 'computer');
        const waiting = post('phone', 'computer', envelope);
        await computer.next();
        expect((await reply('tablet', id)).status).toBe(404);
        expect((await reply('phone', id)).status).toBe(404);
        expect((await reply('computer', id)).status).toBe(201);
        expect((await waiting).status).toBe(200);
        expect((await reply('computer', id)).status).toBe(404);
    });

    it('holds four calls of a device at once, and gives up on one not answered', async () => {
        const computer = await connect('computer');
        const four = [];
        for (let i = 0; i < 4; i++) {
            four.push(post('phone', 'computer', (await call('phone', 'computer')).envelope));
            await computer.next();
        }
        expect((await post('phone', 'computer', (await call('phone', 'computer')).envelope)).status).toBe(429);
        expect((await Promise.all(four)).map((response) => response.status)).toEqual([504, 504, 504, 504]);
    });

    it('cuts off a removed device, and the calls waiting on it', async () => {
        const computer = await connect('computer');
        const waiting = post('phone', 'computer', (await call('phone', 'computer')).envelope);
        await computer.next();
        const key = await importClinicKey(globalThis.crypto.getRandomValues(new Uint8Array(32)));
        const removal = await seal(key, signers['phone'],
            { v: 1, c: CLINIC, k: 'entry', n: 1, p: NO_ENTRY, d: 'phone', e: 0, r: { remove: 'computer' } }, new Uint8Array(1));
        expect((await request('phone', 'POST', 'entries?after=0', removal)).status).toBe(201);
        expect((await waiting).status).toBe(503);
        await vi.waitFor(async () => expect(await computer.next()).toBeNull());
        expect((await request('computer', 'GET', 'calls')).status).toBe(403);
    });
});
