import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createJournalServer } from '../../server/sealed-journal/http';
import { Journal } from '../../server/sealed-journal/journal';
import { JournalStore } from '../../server/sealed-journal/store';
import { loadSqlite, Sqlite3 } from '../engine/load-sqlite';
import { addDevice, madeUpClinic, MadeUpClinic } from '../testing/made-up-clinic';
import { laterDisks, memoryDisks } from '../testing/memory-disks';
import { MemoryStore } from './local-store';

let sqlite3: Sqlite3;
let root: string;
let url: string;
let app: ReturnType<typeof createJournalServer>;
let clinic: MadeUpClinic;
let snapshotsFetched = 0;
let online = true;
const opened: Array<{ close(): void }> = [];

const counted: typeof fetch = (input, init) => {
    if (!online) return Promise.reject(new TypeError('offline'));
    if (/\/snapshot/.test(String(input)) && (init?.method ?? 'GET') === 'GET') snapshotsFetched++;
    return fetch(input, init);
};

beforeAll(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    sqlite3 = await loadSqlite();
});

beforeEach(async () => {
    online = true;
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'sealed-disk-'));
    const journal = new JournalStore(root);
    app = createJournalServer(new Journal(journal, 300));
    url = await app.listen({ port: 0, host: '127.0.0.1' });
    clinic = await madeUpClinic(sqlite3, journal, { devices: ['desk', 'doctor'], patients: 3, visits: 2 });
});

afterEach(async () => {
    opened.splice(0).forEach((device) => device.close());
    await app.close();
    await fs.rm(root, { recursive: true, force: true });
});

async function open(id: string, store: MemoryStore) {
    const device = await addDevice(sqlite3, clinic, id, { origin: url, store, seen: clinic.seen, fetch: counted });
    opened.push(device);
    snapshotsFetched = 0;
    await device.open();
    return device;
}
type Opened = Awaited<ReturnType<typeof open>>;

const desk = { userId: 1, facilityId: 1 };
const register = (on: Opened, i: number) =>
    on.call('savePatient', [{ name: `Kept ${i}`, age: 30, gender: 'Female', mobile: `9${String(i).padStart(9, '0')}` }], desk);
const databaseOf = async (device: Opened) => (await device.fingerprint()).database;

/** The same storage as a service worker finds it: the files cannot be read at once, nor written. */
function asleep(store: MemoryStore) {
    const disks = laterDisks(store.disk!.disks);
    const view: MemoryStore = Object.create(store, { disk: { value: { ...store.disk, disks } } });
    return { view, disks, handBack: () => { store.known = view.known; } };
}

describe('A database kept on the device', () => {
    it('can be read and saved to with no page open, and the page goes on from there', async () => {
        const store = new MemoryStore(memoryDisks());
        const page = await open('desk', store);
        for (let i = 0; i < 60; i++) await register(page, i);
        page.close();
        const doctor = await open('doctor', new MemoryStore(memoryDisks()));
        await register(doctor, 60);
        const { pages, logs } = store.disk!.disks as ReturnType<typeof memoryDisks>;
        const before = [pages, ...logs].map((disk) => Buffer.from(disk.bytes));

        const { view, disks, handBack } = asleep(store);
        const woken = await open('desk', view);
        expect(woken.at.n).toBe(61);
        expect(disks.loads).toBeGreaterThan(0);
        await register(woken, 61);
        await doctor.reach(62);
        expect(doctor.at).toEqual(woken.at);
        woken.close();
        handBack();
        expect([pages, ...logs].every((disk, i) => before[i].equals(disk.bytes))).toBe(true);

        online = false;
        const again = await open('desk', store);
        expect(again.at.n).toBe(62);
        expect(await databaseOf(again)).toBe(await databaseOf(doctor));
    });

    it('finds one patient among a great many visits without reading them all', async () => {
        const store = new MemoryStore(memoryDisks());
        const page = await open('desk', store);
        await register(page, 0);
        await page.run((records) => {
            const add = (records as any).db.prepare(`INSERT INTO visits (patient_id, facility_id, date, status, care_context_ref, diagnosis)
                VALUES (1, 1, '2026-01-01', 'finished', ?, ?)`);
            for (let i = 0; i < 6000; i++) add.run(`CC-${i}`, 'Made-up words '.repeat(30));
        });
        page.close();
        // The next opening makes the index.
        (await open('desk', store)).close();

        const { view, disks } = asleep(store);
        const woken = await open('desk', view);
        const before = disks.loads;
        expect(await woken.run((records) => records.getHipCareContexts(999))).toEqual([]);
        expect(disks.loads - before).toBeLessThan(10);
    });

    it('is not fetched whole with no page open', async () => {
        const { view } = asleep(new MemoryStore(memoryDisks()));
        await expect(open('desk', view)).rejects.toThrow('keeps no copy');
        expect(snapshotsFetched).toBe(0);
    });

    it('is opened from there without the internet, with the saves since it was last brought up to date', async () => {
        const store = new MemoryStore(memoryDisks());
        const first = await open('desk', store);
        // Past one bringing up to date, and some way to the next.
        for (let i = 0; i < 60; i++) await register(first, i);
        const before = await databaseOf(first);
        first.close();
        expect(store.snapshot).toBeNull();

        online = false;
        const again = await open('desk', store);
        expect(again.at.n).toBe(60);
        expect(await databaseOf(again)).toBe(before);
        expect(snapshotsFetched).toBe(0);
    });

    it('says nothing of a patient on the disk', async () => {
        const disks = memoryDisks();
        const device = await open('desk', new MemoryStore(disks));
        for (let i = 0; i < 55; i++) await register(device, i);
        for (const disk of [disks.pages, ...disks.logs]) {
            const text = Buffer.from(disk.bytes);
            expect(text.includes('Kept ')).toBe(false);
            expect(text.includes('SQLite format')).toBe(false);
        }
        expect(disks.pages.size()).toBeGreaterThan(0);
    });

    it('takes over from the sealed copy an older version kept', async () => {
        const store = new MemoryStore();
        const old = await open('desk', store);
        await register(old, 1);
        const before = await databaseOf(old);
        old.close();
        expect(store.snapshot).not.toBeNull();

        const now = Object.assign(new MemoryStore(memoryDisks()), { snapshot: store.snapshot, known: store.known });
        for (const [n, entry] of store.entries) now.entries.set(n, entry);
        const device = await open('desk', now);
        expect(await databaseOf(device)).toBe(before);
        expect(now.snapshot).toBeNull();
        expect(now.disk!.disks.pages.size()).toBeGreaterThan(0);
    });

    it('is fetched again when it can no longer be read', async () => {
        const disks = memoryDisks();
        const store = new MemoryStore(disks);
        const first = await open('desk', store);
        await register(first, 1);
        const before = await databaseOf(first);
        first.close();
        for (const log of disks.logs) log.truncate(0);

        const again = await open('desk', store);
        expect(snapshotsFetched).toBeGreaterThan(0);
        expect(await databaseOf(again)).toBe(before);
    });

    it('is held in memory instead when the device has no room, and the room is given back', async () => {
        const disks = memoryDisks();
        disks.pages.write = () => { throw new Error('This device has no space left'); };
        const store = new MemoryStore(disks);
        const device = await open('desk', store);
        await register(device, 1);
        expect(disks.pages.size()).toBe(0);
        expect(store.snapshot).not.toBeNull();
        const before = await databaseOf(device);
        device.close();

        online = false;
        expect(await databaseOf(await open('desk', store))).toBe(before);
    });

    it('goes on saving when it cannot be brought up to date, and loses nothing', async () => {
        const disks = memoryDisks();
        const store = new MemoryStore(disks);
        const device = await open('desk', store);
        const writes = disks.logs.map((log) => log.write.bind(log));
        for (const log of disks.logs) log.write = () => { throw new Error('This device has no space left'); };
        for (let i = 0; i < 55; i++) await register(device, i);
        const before = await databaseOf(device);
        device.close();
        disks.logs.forEach((log, which) => { log.write = writes[which]; });

        online = false;
        const again = await open('desk', store);
        expect(again.at.n).toBe(55);
        expect(await databaseOf(again)).toBe(before);
    });
});
