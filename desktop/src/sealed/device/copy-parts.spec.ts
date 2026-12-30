import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createJournalServer } from '../../server/sealed-journal/http';
import { Journal } from '../../server/sealed-journal/journal';
import { JournalStore } from '../../server/sealed-journal/store';
import { BLOCK_BYTES, PartSealer } from '../../shared/sealed/parts';
import { loadSqlite, Sqlite3 } from '../engine/load-sqlite';
import { MemoryFile } from '../engine/page-file';
import { addDevice, AddDeviceOptions, madeUpClinic, MadeUpClinic } from '../testing/made-up-clinic';
import { memoryDisks } from '../testing/memory-disks';
import { nameBlocks } from './copy-parts';
import { MemoryStore } from './local-store';

let sqlite3: Sqlite3;
let root: string;
let url: string;
let app: ReturnType<typeof createJournalServer>;
let clinic: MadeUpClinic;
const opened: Array<{ close(): void }> = [];
/** Requests about parts, as `GET name`, and what to do instead of sending the next ones. */
let asked: string[] = [];
let instead: ((method: string, name: string) => Promise<Response> | undefined) | null = null;

const watched: typeof fetch = (input, init) => {
    const name = /\/parts\/([0-9a-f]{32})$/.exec(String(input))?.[1];
    if (!name) return fetch(input, init);
    asked.push(`${init!.method} ${name}`);
    return instead?.(init!.method!, name) ?? fetch(input, init);
};
const count = (method: string) => asked.filter((one) => one.startsWith(method)).length;

beforeAll(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    sqlite3 = await loadSqlite();
});

beforeEach(async () => {
    asked = [];
    instead = null;
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'copy-parts-'));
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

async function open(id: string, store: MemoryStore, over: Partial<AddDeviceOptions> = {}) {
    const device = await addDevice(sqlite3, clinic, id, { origin: url, store, seen: clinic.seen, fetch: watched, ...over });
    opened.push(device);
    await device.open();
    return device;
}
type Opened = Awaited<ReturnType<typeof open>>;

const desk = { userId: 1, facilityId: 1 };
const register = (on: Opened, name: string) => on.call('savePatient', [{ name, age: 30, gender: 'Female', mobile: '9000000009' }], desk);
/** Makes the database several blocks large, in one save. */
const enlarge = (on: Opened) => on.run((records) => {
    const db = (records as any).db;
    db.exec('CREATE TABLE IF NOT EXISTS filler (id INTEGER PRIMARY KEY, data BLOB)');
    for (let i = 0; i < 40; i++) db.prepare('INSERT INTO filler (data) VALUES (randomblob(100000))').run();
});
const databaseOf = async (device: Opened) => (await device.fingerprint()).database;

describe.each([
    { kept: 'in memory', make: () => new MemoryStore() },
    { kept: 'on its disk', make: () => new MemoryStore(memoryDisks()) }
])('A copy in parts, with the database $kept', ({ make }) => {
    it('opens a new device, and the next copy sends only what changed', async () => {
        const a = await open('desk', make());
        await enlarge(a);
        await a.publishSnapshot();
        const all = count('PUT');
        expect(all).toBeGreaterThanOrEqual(4);

        asked = [];
        await register(a, 'After The Copy');
        await a.publishSnapshot();
        expect(count('PUT')).toBeGreaterThan(0);
        expect(count('PUT')).toBeLessThan(all);

        asked = [];
        const b = await open('doctor', make());
        expect(count('GET')).toBe(all);
        expect(b.at).toEqual(a.at);
        expect(await databaseOf(b)).toBe(await databaseOf(a));
        // Nothing has changed since, so the copy it could make is already there.
        asked = [];
        await b.publishSnapshot();
        expect(asked).toEqual([]);
    });

    it('brings a device that was away up to date with only the parts that differ', async () => {
        const store = make();
        const a = await open('desk', make());
        await enlarge(a);
        const away = await open('doctor', store);
        away.close();
        for (const name of ['One', 'Two', 'Three']) await register(a, name);
        await a.publishSnapshot();

        asked = [];
        const back = await open('doctor', store, { jumpAfter: 1 });
        expect(count('GET')).toBeGreaterThan(0);
        expect(count('GET')).toBeLessThan(4);
        expect(back.at).toEqual(a.at);
        expect(await databaseOf(back)).toBe(await databaseOf(a));
    });

    it('leaves the records here as they were when the connection goes half way', async () => {
        const store = make();
        const a = await open('desk', make());
        const away = await open('doctor', store);
        const before = await databaseOf(away);
        const { n } = away.at;
        away.close();
        await enlarge(a);
        await register(a, 'While Away');
        await a.publishSnapshot();

        asked = [];
        let line = true;
        instead = () => {
            if (count('GET') > 2) line = false;
            return line ? undefined : Promise.reject(new TypeError('offline'));
        };
        const offline: typeof fetch = (input, init) => line ? watched(input, init) : Promise.reject(new TypeError('offline'));
        const back = await open('doctor', store, { jumpAfter: 1, fetch: offline });
        expect(back.at.n).toBe(n);
        expect(await databaseOf(back)).toBe(before);
        back.close();

        line = true;
        instead = null;
        const again = await open('doctor', store, { jumpAfter: 1 });
        expect(await databaseOf(again)).toBe(await databaseOf(a));
    });

    it('refuses a part swapped for another', async () => {
        const a = await open('desk', make());
        await enlarge(a);
        await a.publishSnapshot();
        const names = asked.filter((one) => one.startsWith('PUT')).map((one) => one.slice(4));
        const folder = path.join(root, clinic.id, 'snapshots', 'parts');
        await fs.copyFile(path.join(folder, names[1]), path.join(folder, names[2]));
        await expect(open('doctor', make())).rejects.toThrow('The seal on part of a copy is broken');
    });

    it('goes on saving while a copy is made, and the copy is of one moment', async () => {
        const a = await open('desk', make());
        await enlarge(a);
        const saves = (async () => { for (let i = 0; i < 15; i++) await register(a, `Meanwhile ${i}`); })();
        await a.publishSnapshot();
        await saves;
        const b = await open('doctor', make());
        expect(b.at).toEqual(a.at);
        expect(await databaseOf(b)).toBe(await databaseOf(a));
    });

    it('sends every part again under the new key once a device is removed', async () => {
        const a = await open('desk', make());
        await enlarge(a);
        await a.publishSnapshot();
        const before = new Set(asked);
        asked = [];
        await a.removeDevice('doctor');
        expect(count('PUT')).toBeGreaterThanOrEqual(4);
        expect(asked.filter((one) => before.has(one))).toEqual([]);
    });
});

describe('A first copy cut off half way', () => {
    /** A copy of several parts, of which the service then gives only the first `most`. */
    async function cutOffAfter(most: number) {
        const a = await open('desk', new MemoryStore());
        await enlarge(a);
        await a.publishSnapshot();
        const all = count('PUT');
        // By name: several are asked for at once, and may arrive in any order.
        const given = asked.filter((one) => one.startsWith('PUT')).slice(0, most).map((one) => one.slice(4));
        asked = [];
        instead = (_, name) => given.includes(name) ? undefined : Promise.resolve(new Response('{}', { status: 500 }));
        return { a, all };
    }

    it('goes on from the parts already on the disk', async () => {
        const { a, all } = await cutOffAfter(3);
        const store = new MemoryStore(memoryDisks());
        await expect(open('doctor', store)).rejects.toThrow();
        // A later copy, in which some of those parts have changed.
        instead = null;
        await register(a, 'Since Then');
        await a.publishSnapshot();

        asked = [];
        const seen: number[] = [];
        const again = await open('doctor', store, { onDownload: ({ done, of }) => { seen.push(done / of); } });
        expect(count('GET')).toBeLessThan(all);
        expect(seen[0]).toBeGreaterThan(0);
        expect(seen.at(-1)).toBe(1);
        expect(again.at).toEqual(a.at);
        expect(await databaseOf(again)).toBe(await databaseOf(a));
    });

    it('does not take a damaged part for a good one', async () => {
        const { a } = await cutOffAfter(4);
        const disks = memoryDisks();
        const store = new MemoryStore(disks);
        await expect(open('doctor', store)).rejects.toThrow();
        disks.pages.bytes[100] ^= 1;
        instead = null;
        const again = await open('doctor', store);
        expect(await databaseOf(again)).toBe(await databaseOf(a));
    });

    it('waits for the connection to come back, and says so', async () => {
        const { a } = await cutOffAfter(Infinity);
        let failed = false;
        const patchy: typeof fetch = (input, init) => {
            if (!failed && /\/parts\//.test(String(input))) {
                failed = true;
                return Promise.reject(new TypeError('offline'));
            }
            return watched(input, init);
        };
        const waiting: boolean[] = [];
        const b = await open('doctor', new MemoryStore(memoryDisks()), { fetch: patchy, onDownload: (one) => { waiting.push(one.waiting); } });
        expect(waiting).toContain(true);
        expect(waiting.at(-1)).toBe(false);
        expect(await databaseOf(b)).toBe(await databaseOf(a));
    });
});

describe('Names of blocks', () => {
    it('are made again only for a block that changed, and tell nothing without the key', async () => {
        const purpose = { clinic: 'made-up', epoch: 0 };
        const sealer = await PartSealer.of(new Uint8Array(32).fill(1), purpose);
        const file = new MemoryFile(new Uint8Array(3 * BLOCK_BYTES));
        const [one, two, three] = (await nameBlocks(file, sealer))!;
        expect([two, three]).toEqual([one, one]);
        const naming = vi.spyOn(sealer, 'name');

        file.record();
        file.write(new Uint8Array([7]), BLOCK_BYTES + 5);
        const changed = (await nameBlocks(file, sealer))!;
        expect(naming).toHaveBeenCalledTimes(1);
        expect(changed).toEqual([one, expect.not.stringMatching(one), one]);
        file.undo(file.takeChanges()!);
        expect(await nameBlocks(file, sealer)).toEqual([one, one, one]);

        file.truncate(2 * BLOCK_BYTES + 4096);
        expect((await nameBlocks(file, sealer))![2]).not.toBe(one);
        const other = await PartSealer.of(new Uint8Array(32).fill(2), purpose);
        const later = await PartSealer.of(new Uint8Array(32).fill(1), { ...purpose, epoch: 1 });
        for (const another of [other, later]) expect(await another.name(new Uint8Array(BLOCK_BYTES))).not.toBe(one);
        // Some still without a name.
        expect(await nameBlocks(file, later, 2)).toBeNull();
        expect(await nameBlocks(file, later, 2)).toHaveLength(3);
    });
});
