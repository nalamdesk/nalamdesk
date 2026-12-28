/** A journal that copies to S3 as it goes: losing the server, and clearing old saves. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createJournalServer } from '../../server/sealed-journal/http';
import { CLEARING, Journal } from '../../server/sealed-journal/journal';
import { S3Offsite } from '../../server/sealed-journal/offsite';
import { JournalStore } from '../../server/sealed-journal/store';
import { readHeader } from '../../shared/sealed/envelope';
import { loadSqlite, Sqlite3 } from '../engine/load-sqlite';
import { fakeS3, FakeS3 } from '../testing/fake-s3';
import { addDevice, madeUpClinic, MadeUpClinic } from '../testing/made-up-clinic';
import { memoryDisks } from '../testing/memory-disks';
import { MemoryStore } from './local-store';
import { SealedDevice } from './sealed-device';
import { decodeTicket } from '../../shared/sealed/ticket';
import { newDeviceKeys } from './device-keys';
import { JournalClient } from './journal-client';
import { recover, signUp } from './sign-up';

let sqlite3: Sqlite3;
let s3: FakeS3;
let root: string;
let port: number;
let url: string;
let app: ReturnType<typeof createJournalServer>;
let store: JournalStore;
let clinic: MadeUpClinic;
const opened: SealedDevice[] = [];
/** Set for each run of the specs: the database held in memory, or kept on the device's disk. */
let newStore: () => MemoryStore;
const clearing = { keepNewest: 3, minAgeMs: 0, atOnce: 100 };

async function start(rules = clearing) {
    store = new JournalStore(root, new S3Offsite({
        bucket: 'records', region: 'ap-south-1', prefix: 'sealed/', via: s3.url,
        credentials: async () => ({ accessKeyId: 'test', secretAccessKey: 'test' }), delaysMs: [1, 1]
    }));
    app = createJournalServer(new Journal(store, 300, undefined, undefined, undefined, undefined, rules));
    url = await app.listen({ port: port ?? 0, host: '127.0.0.1' });
    port = Number(new URL(url).port);
}

/** The server and its disk are gone; a new one starts from what S3 holds. */
async function loseTheServer() {
    await app.close();
    await fs.rm(root, { recursive: true, force: true });
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'sealed-restored-'));
    await s3.restore(root);
    await start();
}

beforeAll(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    sqlite3 = await loadSqlite();
});

beforeEach(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    port = undefined as unknown as number;
    s3 = await fakeS3();
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'sealed-offsite-'));
    await start();
    clinic = await madeUpClinic(sqlite3, store, { devices: ['desk', 'doctor', 'lab'], patients: 3, visits: 2 });
});

afterEach(async () => {
    opened.splice(0).forEach((device) => device.close());
    await app.close();
    await s3.close();
    await fs.rm(root, { recursive: true, force: true });
});

async function device(id: string, kept = newStore(), snapshotEvery?: number) {
    const sealed = await addDevice(sqlite3, clinic, id, { origin: url, store: kept, seen: clinic.seen, snapshotEvery });
    opened.push(sealed);
    return sealed;
}

const desk = { userId: 1, facilityId: 1 };
let mobiles = 0;
const register = (on: SealedDevice, name: string) =>
    on.call('savePatient', [{ name, age: 30, gender: 'Female', mobile: `91${String(++mobiles).padStart(8, '0')}` }], desk);
const names = async (on: SealedDevice) => ((await on.call('getPatients', ['Testcase'], desk)) as any[]).map((p) => p.name).sort();

const key = (rest: string) => `sealed/${clinic.id}/${rest}`;
const entryKey = (n: number) => key(`entries/${String(n).padStart(12, '0')}`);
const onDisk = async (folder: string) => (await fs.readdir(path.join(root, clinic.id, folder)).catch(() => [])).sort();
const inS3 = (folder: string) => [...s3.objects.keys()].filter((name) => name.startsWith(key(`${folder}/`)));

describe.each([
    { kept: 'in memory', make: () => new MemoryStore() },
    { kept: 'on its disk', make: () => new MemoryStore(memoryDisks()) }
])('a journal copied to S3, its devices\' databases $kept', ({ make }) => {
    beforeEach(() => { newStore = make; });

    it('has each save in S3 by the time the device is told', async () => {
        const a = await device('desk');
        await a.open();
        await register(a, 'First Testcase');
        expect(s3.objects.get(entryKey(1))!.equals(await store.entry(clinic.id, 1))).toBe(true);
        expect(s3.objects.has(key('clinic.json'))).toBe(true);
        expect(s3.objects.has(key('snapshots/000000000000'))).toBe(true);
    });

    it('loses nothing a device was told is saved when the server is lost', async () => {
        const a = await device('desk');
        await a.open();
        await register(a, 'Before Testcase');
        await register(a, 'Also Testcase');
        await loseTheServer();
        await register(a, 'After Testcase');
        const b = await device('doctor');
        await b.open();
        expect(await names(b)).toEqual(['After Testcase', 'Also Testcase', 'Before Testcase']);
    });

    it('comes back after losing a server that held no save yet', async () => {
        await loseTheServer();
        const a = await device('desk');
        await a.open();
        await register(a, 'First Testcase');
        expect(await names(a)).toEqual(['First Testcase']);
    });

    it('does not say saved while S3 cannot be reached, and goes on once it can', async () => {
        const a = await device('desk');
        await a.open();
        s3.fail = () => 500;
        await expect(register(a, 'Refused Testcase')).rejects.toThrow('could not be confirmed');
        expect(await onDisk('entries')).toEqual([]);
        s3.fail = null;
        await register(a, 'Kept Testcase');
        expect(await names(a)).toEqual(['Kept Testcase']);
    });

    it('puts a save that reached S3 without an answer ahead of the next one', async () => {
        const a = await device('desk');
        const b = await device('doctor');
        await a.open();
        await b.open();
        s3.fail = (method, name) => method === 'PUT' && name === entryKey(1) ? 'lost' : null;
        await expect(register(a, 'Unanswered Testcase')).rejects.toThrow('could not be confirmed');
        s3.fail = null;
        await register(b, 'Next Testcase');
        expect(b.at.n).toBe(2);
        await register(a, 'Third Testcase');
        expect(await names(a)).toEqual(['Next Testcase', 'Third Testcase', 'Unanswered Testcase']);
    });

    /** Twenty saves with a copy every fifth, and the copies and clearing finished. */
    async function busy(a: SealedDevice) {
        for (let i = 0; i < 20; i++) await register(a, `Person ${String.fromCharCode(65 + i)} Testcase`);
        await a.publishSnapshot();
        await register(a, 'Person U Testcase');
        await a.publishSnapshot();
        await vi.waitFor(async () => expect((await onDisk('entries')).length).toBeLessThan(10), 10_000);
    }

    it('clears saves that two copies cover, here and in S3, and keeps their steps', async () => {
        const a = await device('desk', newStore(), 5);
        await a.open();
        await busy(a);
        const [, ...rest] = await onDisk('history');
        expect((await onDisk('history')).length).toBeGreaterThan(0);
        expect(rest.length).toBeLessThan(21);
        expect(inS3('entries').length).toBe((await onDisk('entries')).length);
        expect(inS3('history').length).toBe((await onDisk('history')).length);
        // The newest stay.
        expect(await onDisk('entries')).toEqual(expect.arrayContaining(['000000000019', '000000000020', '000000000021']));
    });

    it('brings a device that was away past the cleared saves to the newest copy', async () => {
        const kept = newStore();
        const away = await device('doctor', kept);
        await away.open();
        away.close();
        const a = await device('desk', newStore(), 5);
        await a.open();
        await busy(a);

        const back = await device('doctor', kept);
        await back.open();
        expect(back.at).toEqual(a.at);
        expect(await names(back)).toEqual(await names(a));
        await register(back, 'Returned Testcase');
        await a.reach(back.at.n);
        expect(await names(a)).toContain('Returned Testcase');
    });

    it('brings one that stayed open but heard nothing there too', async () => {
        const away = await device('doctor');
        await away.open();
        const a = await device('desk', newStore(), 5);
        await a.open();
        await busy(a);
        void away.listen();
        await vi.waitFor(() => expect(away.at).toEqual(a.at), 10_000);
    });

    it('lets such a device save at once', async () => {
        const away = await device('doctor');
        await away.open();
        const a = await device('desk', newStore(), 5);
        await a.open();
        await busy(a);
        await register(away, 'Late Testcase');
        await a.reach(away.at.n);
        expect(await names(away)).toContain('Person A Testcase');
        expect(await names(a)).toContain('Late Testcase');
    });

    it('keeps the saves that change the devices, so that a device away can follow them', async () => {
        const kept = newStore();
        const away = await device('doctor', kept);
        await away.open();
        away.close();
        const a = await device('desk', newStore(), 5);
        await a.open();
        await register(a, 'Early Testcase');
        await a.removeDevice('lab');
        await busy(a);
        expect(await onDisk('entries')).toContain('000000000002');

        await loseTheServer();
        const back = await device('doctor', kept);
        await back.open();
        expect(back.devices.current).not.toHaveProperty('lab');
        expect(await names(back)).toEqual(await names(a));
    });

    it('starts again from the cleared journal, and takes a cleared save given back as stored', async () => {
        const a = await device('desk', newStore(), 5);
        await a.open();
        await register(a, 'Given Testcase');
        const first = await store.entry(clinic.id, 1);
        await busy(a);
        expect(await onDisk('entries')).not.toContain('000000000001');
        await app.close();
        await start();
        const journal = new Journal(store);
        const loaded = (await journal.clinic(clinic.id))!;
        expect(await journal.giveBack(loaded, first)).toBe('stored');
        const other = await store.entry(clinic.id, 21);
        expect(readHeader(other).n).toBe(21);
        await register(a, 'Again Testcase');
        expect(a.at.n).toBe(23);
    });

    it('keeps every save while there is only one copy, or they are young', async () => {
        await app.close();
        await start(CLEARING);
        const a = await device('desk', newStore(), 5);
        await a.open();
        for (let i = 0; i < 6; i++) await register(a, `Person ${i} Testcase`);
        await a.publishSnapshot();
        expect(await onDisk('entries')).toHaveLength(6);
        expect(await onDisk('history')).toEqual([]);
    });
});

describe('an organisation signed up with a copy in S3', () => {
    beforeEach(() => { newStore = () => new MemoryStore(); });

    it('can be recovered with a code, and found by its ID, after the server is lost', async () => {
        const first = { id: 'front', ...await newDeviceKeys() };
        const made = await signUp({
            sqlite3, origin: url, invite: await store.createInvite(), device: first,
            admin: { name: 'Dr. Test', username: 'doctor', password: 'a long test password' }
        });
        const { clinic: id } = decodeTicket(made.ticket);
        const journal = () => new JournalClient({ origin: url, clinic: id, device: 'front', signingKey: first.signingKey });
        const organisation = await journal().organisation();
        // Invitations stay on the server.
        expect([...s3.objects.keys()].filter((name) => name.includes('.invites'))).toEqual([]);

        await loseTheServer();
        expect(await journal().organisation()).toBe(organisation);
        const device = { id: 'spare', ...await newDeviceKeys() };
        const { ticket } = await recover({ sqlite3, origin: url, code: made.recoveryCodes[0], device });
        const { clinic: found, keys, devices, former, seen } = decodeTicket(ticket);
        const sealed = new SealedDevice({
            sqlite3, clinic: found, keys, devices, former, seen, device: device.id, signingKey: device.signingKey, boxKey: device.boxKey,
            journal: new JournalClient({ origin: url, clinic: found, device: device.id, signingKey: device.signingKey }),
            store: new MemoryStore()
        });
        opened.push(sealed);
        await sealed.open();
        expect(sealed.devices.current).toHaveProperty('spare');
    });
});
