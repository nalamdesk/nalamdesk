import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createJournalServer } from '../../server/sealed-journal/http';
import { Journal } from '../../server/sealed-journal/journal';
import { JournalStore } from '../../server/sealed-journal/store';
import { loadSqlite, Sqlite3 } from '../engine/load-sqlite';
import { addDevice, madeUpClinic, MadeUpClinic } from '../testing/made-up-clinic';
import { memoryDisks } from '../testing/memory-disks';
import { MemoryStore } from './local-store';

let sqlite3: Sqlite3;
let root: string;
let url: string;
let app: ReturnType<typeof createJournalServer>;
let journal: JournalStore;
let clinic: MadeUpClinic;
const opened: Array<{ close(): void }> = [];

/** A device's connection: down, up, or up but losing the answers to what it sends. */
function line() {
    const state = { up: true, deaf: false };
    const through: typeof fetch = async (input, init) => {
        if (!state.up) throw new TypeError('offline');
        const response = await fetch(input, init);
        if (state.deaf && init?.method === 'POST') throw new TypeError('no answer');
        return response;
    };
    return { state, fetch: through };
}

beforeAll(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    sqlite3 = await loadSqlite();
});

beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'sealed-offline-'));
    journal = new JournalStore(root);
    app = createJournalServer(new Journal(journal, 300));
    url = await app.listen({ port: 0, host: '127.0.0.1' });
    clinic = await madeUpClinic(sqlite3, journal, { devices: ['desk', 'doctor'], patients: 3, visits: 2 });
});

afterEach(async () => {
    opened.splice(0).forEach((device) => device.close());
    await app.close();
    await fs.rm(root, { recursive: true, force: true });
});

/** Set for each run of the specs: the database held in memory, or kept on the device's disk. */
let newStore: () => MemoryStore;

async function device(id: string, to = line(), store = newStore(), seen = clinic.seen) {
    const sealed = await addDevice(sqlite3, clinic, id, { origin: url, store, seen, fetch: to.fetch, offline: true, rejoinEvery: 3_600_000 });
    opened.push(sealed);
    await sealed.open();
    return sealed;
}

const who = { userId: 1, facilityId: 1 };
type Sealed = Awaited<ReturnType<typeof device>>;
const register = (on: Sealed, name: string, mobile: string) => on.run(
    (records) => Number((records.savePatient({ name, mobile, age: 30, gender: 'Female' }) as any).lastInsertRowid),
    { apart: true, userId: 1, method: 'savePatient', args: [{ name, mobile }] });
const queue = (on: Sealed, patient: number) => on.run((records) => records.addToQueue(patient), { apart: true, method: 'addToQueue' });
const read = <T>(on: Sealed, sql: string, ...args: unknown[]) => on.run((records) => (records as any).db.prepare(sql).all(...args) as T[]);
const names = async (on: Sealed) => (await read<{ name: string }>(on, `SELECT name FROM patients WHERE mobile LIKE '955%' ORDER BY name`)).map((row) => row.name);

describe.each([
    { kept: 'in memory', make: () => new MemoryStore() },
    { kept: 'on its disk', make: () => new MemoryStore(memoryDisks()) }
])('SealedDevice saving apart with its database $kept', ({ make }) => {
    beforeEach(() => { newStore = make; });

    it('goes on saving without the service, and joins what others saved meanwhile', async () => {
        const toRoom = line();
        const desk = await device('desk');
        const room = await device('doctor', toRoom);
        toRoom.state.up = false;

        const there = await register(room, 'Room Patient', '9550000001');
        await queue(room, there);
        expect(room.apart).toEqual({ cutOff: true, saves: 2 });
        expect(await names(room)).toEqual(['Room Patient']);

        const here = await register(desk, 'Desk Patient', '9550000002');
        await queue(desk, here);
        expect(await names(desk)).toEqual(['Desk Patient']);

        toRoom.state.up = true;
        await room.rejoin();
        expect(room.apart).toEqual({ cutOff: false, saves: 0 });
        expect(await names(room)).toEqual(['Desk Patient', 'Room Patient']);
        await desk.reach(room.at.n);
        expect((await desk.fingerprint()).database).toBe((await room.fingerprint()).database);
        const tokens = await read<{ token_no: number }>(desk, `SELECT token_no FROM patient_queue WHERE token_date = date('now', 'localtime') ORDER BY token_no`);
        // The made-up clinic's two visits are from earlier days.
        expect(tokens.map((row) => row.token_no)).toEqual([1, 2001]);
    }, 30_000);

    it('keeps waiting saves across a restart, sealed', async () => {
        const to = line();
        const store = newStore();
        const first = await device('doctor', to, store);
        to.state.up = false;
        await register(first, 'Kept Waiting', '9550000003');
        expect(store.waiting).toHaveLength(1);
        expect(Buffer.from(store.waiting[0].sealed).includes('Kept Waiting')).toBe(false);
        first.close();

        const again = await device('doctor', to, store, clinic.seen);
        expect(again.apart).toEqual({ cutOff: true, saves: 1 });
        expect(await names(again)).toEqual(['Kept Waiting']);

        to.state.up = true;
        await again.rejoin();
        expect(store.waiting).toEqual([]);
        const other = await device('desk');
        await other.reach(again.at.n);
        expect(await names(other)).toEqual(['Kept Waiting']);
    }, 30_000);

    it('does not enter twice a save that arrived without an answer', async () => {
        const to = line();
        const room = await device('doctor', to);
        to.state.deaf = true;
        await register(room, 'Once Only', '9550000004');
        expect(room.apart.cutOff).toBe(true);
        to.state.deaf = false;
        await room.rejoin();
        expect(room.apart).toEqual({ cutOff: false, saves: 0 });
        expect(await names(room)).toEqual(['Once Only']);
    }, 30_000);

    it('keeps what is waiting when others save first every time', async () => {
        const to = line();
        const room = await device('doctor', to);
        to.state.up = false;
        await register(room, 'Still Waiting', '9550000009');
        to.state.up = true;
        const commit = (room as any).commit;
        (room as any).commit = async (changes: unknown) => {
            (room as any).database.undo(changes);
            return false;
        };
        await room.rejoin();
        expect(room.apart).toEqual({ cutOff: true, saves: 1 });
        expect(await names(room)).toEqual(['Still Waiting']);
        (room as any).commit = commit;
        await room.rejoin();
        expect(room.apart).toEqual({ cutOff: false, saves: 0 });
        expect(await names(room)).toEqual(['Still Waiting']);
    }, 30_000);

    it('keeps the other person’s change and notes the one that did not fit', async () => {
        const to = line();
        const desk = await device('desk');
        const room = await device('doctor', to);
        const id = await register(desk, 'Shared', '9550000005');
        await room.reach(desk.at.n);
        to.state.up = false;
        const change = (on: Sealed, mobile: string) => on.run(
            (records) => records.savePatient({ ...(records.getPatientById(id) as any), mobile }),
            { apart: true, userId: 1, method: 'savePatient', args: [{ id, mobile }] });
        await change(room, '9550000006');
        await change(desk, '9550000007');
        to.state.up = true;
        await room.rejoin();

        expect(await read(room, 'SELECT mobile FROM patients WHERE id = ?', id)).toEqual([{ mobile: '9550000007' }]);
        expect(await read(room, 'SELECT method, table_name, reason, device FROM sealed_review'))
            .toEqual([{ method: 'savePatient', table_name: 'patients', reason: 'data', device: 'doctor' }]);
    }, 30_000);

    it('refuses what needs the service, and keeps nothing of it', async () => {
        const to = line();
        const room = await device('doctor', to);
        to.state.up = false;
        await register(room, 'Before', '9550000008');
        const before = await room.fingerprint();
        await expect(room.run((records) => records.saveSettings({ clinic_name: 'Changed Apart' }))).rejects.toThrow('needs the internet');
        await expect(room.addDevice('phone-000001', new Uint8Array(64))).rejects.toThrow('needs the internet');
        expect(await room.fingerprint()).toEqual(before);
    }, 30_000);
});
