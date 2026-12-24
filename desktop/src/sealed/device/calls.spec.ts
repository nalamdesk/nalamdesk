import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createJournalServer } from '../../server/sealed-journal/http';
import { Journal } from '../../server/sealed-journal/journal';
import { JournalStore } from '../../server/sealed-journal/store';
import { CallHeader, sealCall } from '../../shared/sealed/calls';
import { frame } from '../../shared/sealed/wire';
import { loadSqlite, Sqlite3 } from '../engine/load-sqlite';
import { addDevice, madeUpClinic, MadeUpClinic, madeUpDevice } from '../testing/made-up-clinic';
import { answerCalls, CallContext, NOT_CONNECTED, WRONG_CLOCK } from './calls';
import { importBoxKey, importSigningKey } from './device-keys';
import { MemoryStore } from './local-store';

let sqlite3: Sqlite3;

beforeAll(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    sqlite3 = await loadSqlite();
});

const actor = { userId: 1, facilityId: 1 };

describe('a call from one device to the clinic computer', () => {
    let root: string;
    let url: string;
    let app: ReturnType<typeof createJournalServer>;
    let clinic: MadeUpClinic;
    const opened: Array<{ close(): void }> = [];

    beforeEach(async () => {
        root = await fs.mkdtemp(path.join(os.tmpdir(), 'sealed-calls-'));
        const journal = new JournalStore(root);
        app = createJournalServer(new Journal(journal, 300));
        url = await app.listen({ port: 0, host: '127.0.0.1' });
        clinic = await madeUpClinic(sqlite3, journal, { devices: ['desk', 'computer'], patients: 3, visits: 2 });
    });

    afterEach(async () => {
        opened.splice(0).forEach((device) => device.close());
        await app.close();
        await fs.rm(root, { recursive: true, force: true });
    });

    async function device(id: string) {
        const sealed = await addDevice(sqlite3, clinic, id, { origin: url, store: new MemoryStore(), seen: clinic.seen });
        opened.push(sealed);
        await sealed.open();
        return sealed;
    }

    /** The computer takes calls, and runs each on its own records. */
    async function computer() {
        const it = await device('computer');
        const handle = vi.fn(async ({ method, args, actor: by }) => {
            if (method === 'fail') throw new Error('Not allowed for your role');
            return it.call(method, args, by);
        });
        void it.answer(handle, { aheadSeconds: 0 });
        return { it, handle };
    }

    /** Asks until the computer's stream is up. */
    const whenConnected = <T>(ask: () => Promise<T>) => vi.waitFor(ask, { timeout: 5000, interval: 200 });

    it('waits its turn when a screen asks for more at once than the journal holds', async () => {
        const desk = await device('desk');
        const { handle } = await computer();
        await whenConnected(() => desk.ask('computer', 'getPatients', ['nobody'], actor));
        const found = await Promise.all(Array.from({ length: 9 }, () => desk.ask('computer', 'getPatients', ['nobody'], actor)));
        expect(found).toHaveLength(9);
        expect(handle.mock.calls.length).toBeGreaterThanOrEqual(10);
    });

    it('runs there, and what it saved shows on the device that asked', async () => {
        const desk = await device('desk');
        const { it: other, handle } = await computer();
        await whenConnected(() => desk.ask('computer', 'getPatients', ['nobody'], actor));
        handle.mockClear();
        await desk.ask('computer', 'savePatient', [{ name: 'Zubeida Testcase', age: 30, gender: 'Female', mobile: '9111100000' }], actor);
        expect(handle).toHaveBeenCalledTimes(1);
        expect(handle.mock.calls[0][0]).toMatchObject({ method: 'savePatient', actor, from: 'desk' });
        expect(desk.at).toEqual(other.at);
        expect((await desk.call('getPatients', ['9111100000'], actor) as any[]).map((p) => p.name)).toEqual(['Zubeida Testcase']);
    });

    it('sees what the asking device had just saved', async () => {
        const desk = await device('desk');
        const { it: other } = await computer();
        await whenConnected(() => desk.ask('computer', 'getPatients', ['nobody'], actor));
        await desk.call('savePatient', [{ name: 'Yusuf Testcase', age: 40, gender: 'Male', mobile: '9222200000' }], actor);
        const found = await desk.ask('computer', 'getPatients', ['9222200000'], actor) as any[];
        expect(found.map((p) => p.name)).toEqual(['Yusuf Testcase']);
        expect(other.at.n).toBe(desk.at.n);
    });

    it('brings back what was refused there', async () => {
        const desk = await device('desk');
        await computer();
        await whenConnected(() => desk.ask('computer', 'getPatients', ['nobody'], actor));
        await expect(desk.ask('computer', 'fail', [], actor)).rejects.toThrow('Not allowed for your role');
    });

    it('says when the computer is not there', async () => {
        const desk = await device('desk');
        await expect(desk.ask('computer', 'getPatients', ['x'], actor)).rejects.toThrow(NOT_CONNECTED);
        await expect(desk.ask('gone', 'getPatients', ['x'], actor)).rejects.toThrow(NOT_CONNECTED);
    });
});

/** A service that hands the computer whatever the test gives it. */
describe('what the clinic computer takes', () => {
    const devices: Record<string, Uint8Array> = {};
    const signing: Record<string, CryptoKey> = {};
    let boxKey: CryptoKey;
    let stream: ReadableStreamDefaultController<Uint8Array> | null;
    let replies: Array<{ id: string; sealed: Uint8Array }>;
    let handle: ReturnType<typeof vi.fn>;
    let report: ReturnType<typeof vi.fn<(error: any) => void>>;
    let stop: AbortController;
    let running: Promise<void>;

    beforeEach(async () => {
        for (const id of ['phone', 'tablet', 'computer']) {
            const made = await madeUpDevice();
            devices[id] = made.publicKeys;
            signing[id] = await importSigningKey(made.signingKey);
            if (id === 'computer') boxKey = await importBoxKey(made.boxKey);
        }
        stream = null;
        replies = [];
        handle = vi.fn(async () => 'done');
        report = vi.fn<(error: any) => void>();
        stop = new AbortController();
        const context = {
            clinic: 'clinic-1', device: 'computer', signingKey: signing['computer'], boxKey,
            devices: () => devices, at: () => 7, reach: async () => undefined,
            journal: {
                calls: async (signal: AbortSignal) => new Response(new ReadableStream<Uint8Array>({
                    start: (controller) => {
                        stream = controller;
                        signal.addEventListener('abort', () => controller.error(new Error('closed')));
                    }
                })),
                reply: async (id: string, sealed: Uint8Array) => { replies.push({ id, sealed }); }
            }
        } as unknown as CallContext;
        running = answerCalls(context, handle as any, stop.signal, { aheadSeconds: 0, onError: report });
        await vi.waitFor(() => expect(stream).not.toBeNull(), { timeout: 3000 });
    });

    afterEach(async () => {
        stop.abort();
        await running;
        delete devices['removed'];
    });

    async function made(from: string, over: Partial<CallHeader> = {}, signer = signing[from]) {
        const header: CallHeader = {
            v: 1, c: 'clinic-1', from, to: 'computer', t: Math.floor(Date.now() / 1000), n: 7,
            id: Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(16))).toString('base64url'), ...over
        };
        const sent = await sealCall(header, { actor, method: 'ping', args: [] }, devices['computer'], signer);
        return { ...sent, id: header.id };
    }
    const send = (envelope: Uint8Array) => stream!.enqueue(frame(envelope));
    const settle = () => new Promise((resolve) => setTimeout(resolve, 200));

    it('runs a call once, and only its sender can open the reply', async () => {
        const first = await made('phone');
        const second = await made('tablet');
        send(first.envelope);
        await vi.waitFor(() => expect(replies).toHaveLength(1));
        send(first.envelope);
        await settle();
        expect(handle).toHaveBeenCalledTimes(1);
        expect(replies).toHaveLength(1);
        expect(await first.openReply(replies[0].sealed)).toEqual({ ok: 'done', n: 7 });
        await expect(second.openReply(replies[0].sealed)).rejects.toThrow('not the one to this call');
    });

    it('ignores what no approved device signed for it', async () => {
        const changed = (await made('phone')).envelope.slice();
        changed[Buffer.from(changed).indexOf('"n":7') + 4] = '8'.charCodeAt(0);
        send(changed);
        send((await made('phone', {}, signing['tablet'])).envelope);
        send((await made('phone', { to: 'tablet' })).envelope);
        send((await made('phone', { c: 'clinic-2' })).envelope);
        send((await made('removed', {}, signing['phone'])).envelope);
        await settle();
        expect(handle).not.toHaveBeenCalled();
        expect(replies).toHaveLength(0);
    });

    it('does not open a call whose header the sender\'s key did not seal', async () => {
        const good = (await made('phone')).envelope;
        const other = good.slice(0, -64);
        other[Buffer.from(other).indexOf('"n":7') + 4] = '8'.charCodeAt(0);
        const resigned = new Uint8Array([...other, ...new Uint8Array(await globalThis.crypto.subtle.sign('Ed25519', signing['phone'], other))]);
        send(resigned);
        await vi.waitFor(() => expect(report).toHaveBeenCalled());
        expect(report.mock.calls[0][0].message).toBe('The call cannot be opened');
        expect(handle).not.toHaveBeenCalled();
    });

    it('refuses a call that is old or from a clock that runs ahead, and says why', async () => {
        const now = Math.floor(Date.now() / 1000);
        for (const t of [now - 61, now + 60]) {
            const call = await made('phone', { t });
            const before = replies.length;
            send(call.envelope);
            await vi.waitFor(() => expect(replies).toHaveLength(before + 1));
            expect((await call.openReply(replies[before].sealed)).error).toBe(WRONG_CLOCK);
        }
        expect(handle).not.toHaveBeenCalled();
    });
});
