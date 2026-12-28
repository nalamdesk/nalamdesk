import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createJournalServer } from '../../server/sealed-journal/http';
import { Journal } from '../../server/sealed-journal/journal';
import { JournalStore } from '../../server/sealed-journal/store';
import { loadSqlite, Sqlite3 } from '../engine/load-sqlite';
import { MIGRATIONS } from '../../main/schema/migrations';
import { MemoryStore } from './local-store';
import { readHeader, unseal } from '../../shared/sealed/envelope';
import { importClinicKey, importRoster } from '../../shared/sealed/ticket';
import { memoryDisks } from '../testing/memory-disks';
import { addDevice, madeUpClinic, MadeUpClinic, madeUpDevice } from '../testing/made-up-clinic';

let sqlite3: Sqlite3;
let root: string;
let url: string;
let app: ReturnType<typeof createJournalServer>;
let journal: JournalStore;
let clinic: MadeUpClinic;
let online = true;
const opened: Array<{ close(): void }> = [];
/** Set for each run of the specs: the database held in memory, or kept on the device's disk. */
let newStore: () => MemoryStore;

const fetchOrFail: typeof fetch = (input, init) => online ? fetch(input, init) : Promise.reject(new TypeError('offline'));

beforeAll(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    sqlite3 = await loadSqlite();
});

beforeEach(async () => {
    online = true;
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'sealed-device-'));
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

async function device(id: string, store = newStore(), seen = clinic.seen, snapshotEvery?: number, jumpAfter?: number) {
    const sealed = await addDevice(sqlite3, clinic, id, { origin: url, store, seen, fetch: fetchOrFail, snapshotEvery, jumpAfter });
    opened.push(sealed);
    return sealed;
}

/** Waits until the service has a copy of the records as of entry `n` or later. */
const published = (n: number) => vi.waitFor(async () => {
    const { value } = await journal.snapshots(clinic.id).next();
    expect(readHeader(value!.envelope).n).toBeGreaterThanOrEqual(n);
}, 10_000);

const desk = { userId: 1, facilityId: 1 };
const register = (on: Awaited<ReturnType<typeof device>>, name: string, mobile: string) =>
    on.call('savePatient', [{ name, age: 30, gender: 'Female', mobile }], desk) as Promise<any>;
const found = async (on: Awaited<ReturnType<typeof device>>, mobile: string) =>
    ((await on.call('getPatients', [mobile], desk)) as any[]).map((p) => p.name);

describe.each([
    { kept: 'in memory', make: () => new MemoryStore() },
    { kept: 'on its disk', make: () => new MemoryStore(memoryDisks()) }
])('SealedDevice with its database $kept', ({ make }) => {
    beforeEach(() => { newStore = make; });

    it('saves through the journal, and another device sees it', async () => {
        const a = await device('desk');
        const b = await device('doctor');
        await a.open();
        await b.open();
        await register(a, 'Zubeida Testcase', '9111100000');
        expect(a.at.n).toBe(1);
        void b.listen();
        await vi.waitFor(() => expect(b.at.n).toBe(1));
        expect(await found(b, '9111100000')).toEqual(['Zubeida Testcase']);
        expect((await b.fingerprint()).database).toBe((await a.fingerprint()).database);
        // What the journal holds says nothing about the patient.
        expect((await journal.entry(clinic.id, 1)).includes('Zubeida')).toBe(false);
    });

    it('shows the same check code on devices that are level', async () => {
        const a = await device('desk');
        const b = await device('doctor');
        await a.open();
        await b.open();
        expect(await b.checkCode()).toEqual(await a.checkCode());
        await register(a, 'Zubeida Testcase', '9111100000');
        const ahead = await a.checkCode();
        expect(ahead.n).toBe(1);
        expect((await b.checkCode()).n).toBe(0);
        void b.listen();
        await vi.waitFor(async () => expect(await b.checkCode()).toEqual(ahead));
    });

    it('runs a save again when another device got there first, keeping numbers unique', async () => {
        const a = await device('desk');
        const b = await device('doctor');
        await a.open();
        await b.open();
        const saves = [];
        for (let i = 0; i < 4; i++) saves.push(register(a, `Desk ${i}`, `922220000${i}`), register(b, `Doctor ${i}`, `933330000${i}`));
        await Promise.all(saves);
        await a.call('getPatients', ['9'], desk);
        const c = await device('desk', newStore(), a.at.n > b.at.n ? a.at : b.at);
        await c.open();
        const patients = (await c.call('getPatients', ['Desk'], desk)) as any[];
        expect(patients).toHaveLength(4);
        const mrns = ((await c.call('getPatients', [''], desk)) as any[]).map((p) => p.mrn);
        expect(new Set(mrns).size).toBe(mrns.length);
        expect(c.at.n).toBe(8);
    });

    it('opens again from what it kept, and reads without the internet', async () => {
        const store = newStore();
        const first = await device('desk', store);
        await first.open();
        await register(first, 'Kept Locally', '9444400000');
        first.close();

        online = false;
        const again = await device('desk', store);
        expect((await again.open()).offline).toBe(true);
        expect(await found(again, '9444400000')).toEqual(['Kept Locally']);
    });

    it('does not keep a save it cannot confirm', async () => {
        const a = await device('desk');
        await a.open();
        const before = await a.fingerprint();
        online = false;
        await expect(register(a, 'Never Sent', '9555500000')).rejects.toThrow('could not be confirmed');
        expect(await a.fingerprint()).toEqual(before);
        online = true;
        await register(a, 'Sent Later', '9555500001');
        expect(await found(a, '95555')).toEqual(['Sent Later']);
    }, 15_000);

    it('refuses an old copy: on a new device from its join code, and on one that saw further', async () => {
        const store = newStore();
        const a = await device('desk', store);
        await a.open();
        await register(a, 'Later Removed', '9666600000');
        const seen = a.at;
        a.close();
        await fs.rm(path.join(root, clinic.id, 'entries', '000000000001'));
        await app.close();
        app = createJournalServer(new Journal(journal));
        url = await app.listen({ port: 0, host: '127.0.0.1' });

        const joining = await device('doctor', newStore(), seen);
        await expect(joining.open()).rejects.toThrow('old copy');
        await expect(joining.call('getPatients', [''], desk)).rejects.toThrow('not open');
        const returning = await device('desk', Object.assign(newStore(), { known: { ...seen, current: clinic.devices, former: {}, wraps: {} } }));
        await expect(returning.open()).rejects.toThrow('old copy');
    });

    /** The service again, from a copy taken before the entries from `from` on. */
    const restoreBefore = async (from: number) => {
        await app.close();
        const folder = (kind: string) => path.join(root, clinic.id, kind);
        for (const kind of ['entries', 'snapshots']) {
            for (const name of await fs.readdir(folder(kind))) if (Number(name) >= from) await fs.rm(path.join(folder(kind), name));
        }
        const port = Number(new URL(url).port);
        app = createJournalServer(new Journal(journal, 300));
        url = await app.listen({ port, host: '127.0.0.1' });
    };

    it('gives back what a journal restored from an older copy has lost, a removal included', async () => {
        const store = newStore();
        const a = await device('desk', store);
        await a.open();
        await register(a, 'Before The Copy', '9666600001');
        await register(a, 'After The Copy', '9666600003');
        await a.removeDevice('doctor');
        const seen = a.at;
        a.close();
        await restoreBefore(2);

        const again = await device('desk', store);
        await again.open();
        expect(again.at).toEqual(seen);
        expect(await found(again, '96666')).toHaveLength(2);
        // The removal stands again: the removed device is turned away.
        await expect((await device('doctor')).open()).rejects.toThrow('removed from the organisation');
    });

    it('gives back before saving, when the journal was restored while it was open', async () => {
        const a = await device('desk');
        await a.open();
        await register(a, 'Lost And Found', '9666600004');
        await restoreBefore(1);
        await register(a, 'Saved After', '9666600005');
        expect(a.at.n).toBe(2);
        const b = await device('doctor');
        await b.open();
        expect(await found(b, '96666')).toHaveLength(2);
    }, 15_000);

    it('stops when others have saved over what the journal lost', async () => {
        const store = newStore();
        const a = await device('desk', store);
        await a.open();
        await register(a, 'Lost For Good', '9666600006');
        a.close();
        await restoreBefore(1);
        const b = await device('doctor');
        await b.open();
        await register(b, 'Saved Instead', '9666600007');
        await expect((await device('desk', store)).open()).rejects.toThrow(/does not follow|different history/);
        expect(await found(b, '96666')).toEqual(['Saved Instead']);
    });

    it('opens offline after joining with a code older than the snapshot', async () => {
        const a = await device('desk', newStore(), clinic.seen, 1);
        await a.open();
        await register(a, 'In Snapshot', '9666600002');
        await published(1);
        const store = newStore();
        const joining = await device('doctor', store);
        await joining.open();
        joining.close();
        online = false;
        const again = await device('doctor', store);
        await again.open();
        expect(await found(again, '9666600002')).toEqual(['In Snapshot']);
    });

    it('stops saving once the journal offers something it will not accept', async () => {
        const a = await device('desk');
        const b = await device('doctor');
        await a.open();
        await b.open();
        await register(a, 'First', '9777700000');
        const entry = path.join(root, clinic.id, 'entries', '000000000001');
        const bytes = await fs.readFile(entry);
        bytes[bytes.length - 80] ^= 1;
        await fs.writeFile(entry, bytes);
        await expect(register(b, 'Second', '9777700001')).rejects.toThrow('signature');
        await expect(b.call('getPatients', [''], desk)).rejects.toThrow('signature');
    });

    it('joins with an old code by checking hashes, not by fetching every save', async () => {
        const a = await device('desk', newStore(), clinic.seen, 4);
        await a.open();
        for (let i = 1; i <= 4; i++) await register(a, `Save ${i}`, `900000000${i}`);
        await published(4);

        const asked: string[] = [];
        const watched: typeof fetch = (input, init) => (asked.push(String(input).split('/').pop()!), fetch(input, init));
        const b = await addDevice(sqlite3, clinic, 'doctor', { origin: url, store: newStore(), seen: clinic.seen, fetch: watched });
        opened.push(b);
        await b.open();
        expect(b.at).toEqual(a.at);
        expect(asked).toContain('chain?after=0');
        // Only the look past the snapshot and at the last entry, none from the start.
        expect(asked).not.toContain('entries?after=0');
    });

    it('refuses a snapshot that the journal\'s entries do not lead to', async () => {
        const a = await device('desk', newStore(), clinic.seen, 2);
        await a.open();
        await register(a, 'One', '9000000011');
        await register(a, 'Two', '9000000012');
        await published(2);
        const file = path.join(root, clinic.id, 'entries', '000000000001');
        const bytes = await fs.readFile(file);
        bytes[bytes.length - 80] ^= 1;
        await fs.writeFile(file, bytes);
        await app.close();
        app = createJournalServer(new Journal(journal));
        url = await app.listen({ port: 0, host: '127.0.0.1' });
        await expect((await device('doctor')).open()).rejects.toThrow('does not continue the history');
    });

    it('takes the newer copy when it returns far behind', async () => {
        const store = newStore();
        const away = await device('doctor', store);
        await away.open();
        away.close();
        const a = await device('desk', newStore(), clinic.seen, 3);
        await a.open();
        for (let i = 1; i <= 4; i++) await register(a, `Away ${i}`, `900000002${i}`);
        await published(3);

        const back = await device('doctor', store, clinic.seen, undefined, 2);
        await back.open();
        expect(back.at).toEqual(a.at);
        expect((await back.fingerprint()).database).toBe((await a.fingerprint()).database);
        // The copy it keeps is now the newer one.
        const kept = await store.load();
        if (store.disk) expect(kept.snapshot).toBeNull();
        else expect(readHeader(kept.snapshot!).n).toBeGreaterThanOrEqual(3);
    });

    /** A device the clinic does not have yet, with its own new keys. */
    async function newcomer(id: string) {
        const made = await madeUpDevice();
        clinic.signingKeys[id] = made.signingKey;
        clinic.boxKeys[id] = made.boxKey;
        return made.publicKeys;
    }

    type Code = Awaited<ReturnType<Awaited<ReturnType<typeof device>>['addDevice']>>;

    async function join(id: string, code: Code,
        store = newStore()) {
        const sealed = await addDevice(sqlite3, clinic, id, { origin: url, store, fetch: fetchOrFail, ...code });
        opened.push(sealed);
        return sealed;
    }

    it('adds a device that can then open and save, and every device learns of it', async () => {
        const a = await device('desk');
        const b = await device('doctor');
        await a.open();
        await b.open();
        const code = await a.addDevice('nurse', await newcomer('nurse'));
        const c = await join('nurse', code);
        await c.open();
        await register(c, 'From The New One', '9123400001');
        expect(await found(a, '9123400001')).toEqual([]); // not caught up yet
        await register(b, 'After It', '9123400002');
        expect(Object.keys(b.devices.current).sort()).toEqual(['desk', 'doctor', 'nurse']);
        expect(await found(b, '91234')).toHaveLength(2);
    });

    it('stops a removed device at once, and keeps what it saved before', async () => {
        const store = newStore();
        const a = await device('desk');
        const b = await device('doctor', store);
        await a.open();
        await b.open();
        await register(b, 'Before Removal', '9123400003');
        await a.removeDevice('doctor');
        expect(a.devices.former['doctor']).toBeDefined();

        await expect(register(b, 'Too Late', '9123400004')).rejects.toThrow('removed from the organisation');
        await expect(b.call('getPatients', [''], desk)).rejects.toThrow('removed from the organisation');
        expect(await found(a, '91234')).toEqual(['Before Removal']);
        const again = await device('doctor', store);
        await expect(again.open()).rejects.toThrow('removed from the organisation');
    });

    it('marks a device until it shows that it has followed a removal', async () => {
        const a = await device('desk');
        const b = await device('doctor');
        await a.open();
        await a.addDevice('gone', await newcomer('gone'));
        await b.open();
        expect(await a.behind()).toEqual([]);

        await a.removeDevice('gone');
        expect(await a.behind()).toEqual(['doctor']);
        // It takes the removal and answers it, while the desk's own answer takes the same number.
        void b.listen();
        await vi.waitFor(async () => {
            await a.reach(a.at.n + 1, 200);
            expect(await a.behind()).toEqual([]);
        }, { timeout: 10_000 });
        await vi.waitFor(async () => expect(await b.behind()).toEqual([]));
    });

    it('says it again when it could not be saved the first time', async () => {
        const a = await device('desk');
        const b = await device('doctor');
        await a.open();
        await a.addDevice('gone', await newcomer('gone'));
        await b.open();
        const refused = vi.spyOn((b as any).options.journal, 'append').mockRejectedValueOnce(new Error('refused'));
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        void b.listen();

        await a.removeDevice('gone');
        await vi.waitFor(() => expect(refused).toHaveBeenCalled());
        // Anything on the stream brings the next try.
        await register(a, 'After The Refusal', '9123400010');
        await vi.waitFor(async () => {
            await a.reach(a.at.n + 1, 200);
            expect(await a.behind()).toEqual([]);
        }, { timeout: 10_000 });
    });

    it('keeps a device marked when the service hides a removal from it', async () => {
        const store = newStore();
        const a = await device('desk');
        const b = await device('doctor', store);
        await a.open();
        await a.addDevice('gone', await newcomer('gone'));
        await b.open();

        // A service that keeps a copy from before the removal, and shows that to the doctor.
        const copy = `${root}-fork`;
        await fs.cp(root, copy, { recursive: true });
        await a.removeDevice('gone');
        b.close();
        const fork = createJournalServer(new Journal(new JournalStore(copy), 300));
        try {
            const forkUrl = await fork.listen({ port: 0, host: '127.0.0.1' });
            const hidden = await addDevice(sqlite3, clinic, 'doctor', { origin: forkUrl, store, seen: clinic.seen });
            opened.push(hidden);
            await hidden.open();
            void hidden.listen();
            await register(hidden, 'Under The Old Key', '9123400009');
            expect(await a.behind()).toEqual(['doctor']);
        } finally {
            opened.splice(0).forEach((one) => one.close());
            await fork.close();
            await fs.rm(copy, { recursive: true, force: true });
        }
    });

    it('moves the others to a new clinic key, which the removed one cannot get', async () => {
        const kept = newStore();
        const a = await device('desk');
        const b = await device('doctor');
        await a.open();
        await b.open();
        const code = await a.addDevice('nurse', await newcomer('nurse'));
        const nurse = await join('nurse', code, kept);
        await nurse.open();
        await a.removeDevice('doctor');
        await register(a, 'Under The New Key', '9123400007');

        const last = await journal.entry(clinic.id, a.at.n);
        expect(readHeader(last).e).toBe(1);
        const oldKey = await importClinicKey(clinic.key);
        const roster = await importRoster(clinic.devices);
        await expect(unseal(oldKey, roster, last, { c: clinic.id, k: 'entry' })).rejects.toThrow('seal is broken');
        // Back from there to the save that changed the devices.
        let changed = a.at.n;
        while (!readHeader(await journal.entry(clinic.id, changed)).r) changed--;
        const removal = await unseal(oldKey, roster, await journal.entry(clinic.id, changed), { c: clinic.id, k: 'entry' });
        expect(Object.keys(JSON.parse(new TextDecoder().decode(removal.plain)).keys).sort()).toEqual(['desk', 'nurse']);

        // The one that stayed follows along, and opens again with its old join code.
        expect(await found(nurse, '9123400007')).toEqual([]);
        await register(nurse, 'After The Change', '9123400008');
        expect(await found(nurse, '912340000')).toHaveLength(2);
        nurse.close();
        const again = await join('nurse', code, kept);
        await again.open();
        expect(await found(again, '912340000')).toHaveLength(2);
        expect(again.at).toEqual(nurse.at);

        // A code made now carries both keys, and opens what each of them sealed.
        const late = await join('locum', await a.addDevice('locum', await newcomer('locum')));
        await late.open();
        expect(await found(late, '912340000')).toHaveLength(2);
    });

    it('lets a device join with a code made before another was removed', async () => {
        const a = await device('desk');
        await a.open();
        const b = await device('doctor');
        await b.open();
        await register(b, 'Saved Then Removed', '9123400005');
        const code = await a.addDevice('nurse', await newcomer('nurse'));
        await a.removeDevice('doctor');

        const c = await join('nurse', code);
        await c.open();
        expect(Object.keys(c.devices.current).sort()).toEqual(['desk', 'nurse']);
        expect(await found(c, '9123400005')).toEqual(['Saved Then Removed']);
    });

    it('will not add an id again, or let a device remove itself', async () => {
        const a = await device('desk');
        await a.open();
        await expect(a.addDevice('doctor', await newcomer('other'))).rejects.toThrow('already been a device');
        await expect(a.removeDevice('desk')).rejects.toThrow('cannot remove itself');
        await register(a, 'Still Working', '9123400006'); // a mistake does not lock the device
    });

    it('publishes snapshots that a later device opens from', async () => {
        const a = await device('desk', newStore(), clinic.seen, 2);
        await a.open();
        await register(a, 'One', '9888800001');
        await register(a, 'Two', '9888800002');
        await register(a, 'Three', '9888800003');
        await published(2);

        const b = await device('doctor', newStore(), clinic.seen); // an older join code
        await b.open();
        expect(await found(b, '98888')).toHaveLength(3);
        expect(b.at).toEqual(a.at);
    });

    describe('when NalamDesk is updated', () => {
        const added = MIGRATIONS.length;
        /** Makes this process the newer NalamDesk, until `older` is called. */
        const newer = () => MIGRATIONS.push({
            version: MIGRATIONS[added - 1].version + 1,
            up: (db: any) => db.exec('CREATE TABLE later (note TEXT)')
        } as (typeof MIGRATIONS)[number]);
        const older = () => { MIGRATIONS.length = added; };
        afterEach(older);

        it('brings the records up to date once, and stops devices still on the old code', async () => {
            const a = await device('desk');
            await a.open();
            await register(a, 'Zubeida Testcase', '9111100000');
            const alarm = vi.fn();
            const old = await addDevice(sqlite3, clinic, 'doctor', { origin: url, store: newStore(), seen: clinic.seen, fetch: fetchOrFail, onAlarm: alarm });
            opened.push(old);
            await old.open();

            newer();
            const updated = await device('desk');
            await updated.open();
            expect(updated.at.n).toBe(2);
            expect(await found(updated, '9111100000')).toEqual(['Zubeida Testcase']);
            // A second updated device finds it done.
            const second = await device('doctor');
            await second.open();
            expect(second.at.n).toBe(2);

            older();
            await expect(register(old, 'Too Late', '9222200000')).rejects.toThrow('Reload this page');
            await expect(register(old, 'Still Too Late', '9222200001')).rejects.toThrow('Reload this page');
            expect(alarm).toHaveBeenCalledWith(expect.stringContaining('Reload this page'));
            const fresh = await device('doctor', newStore(), updated.at);
            await expect(fresh.open()).rejects.toThrow('Reload this page');
            // Nothing of the old device's was stored.
            newer();
            const after = await device('desk');
            await after.open();
            expect(after.at.n).toBe(2);
        });

        it('waits for the internet rather than run new code on old records', async () => {
            const store = newStore();
            const first = await device('desk', store);
            await first.open();
            await register(first, 'Kept Locally', '9444400000');
            first.close();

            newer();
            online = false;
            const offline = await device('desk', store);
            await expect(offline.open()).rejects.toThrow('Connect to the internet');
            online = true;
            const back = await device('desk', store);
            await back.open();
            expect(await found(back, '9444400000')).toEqual(['Kept Locally']);
        });
    });
});
