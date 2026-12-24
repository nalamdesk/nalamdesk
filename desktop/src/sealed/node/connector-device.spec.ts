import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createJournalServer } from '../../server/sealed-journal/http';
import { Journal } from '../../server/sealed-journal/journal';
import { JournalStore } from '../../server/sealed-journal/store';
import type { ConnectorDevice, KeyWrapper } from '../../shared/sealed/connector';
import { decodeJoinRequest, encodeTicket } from '../../shared/sealed/ticket';
import { loadSqlite, Sqlite3 } from '../engine/load-sqlite';
import { MemoryStore } from '../device/local-store';
import { addDevice, madeUpClinic, MadeUpClinic } from '../testing/made-up-clinic';
import { acceptJoinCode, joinRequest, openConnector } from './connector-device';

/** A keychain stand-in that really changes the bytes. */
const keyStore: KeyWrapper = {
    protect: (value) => Buffer.from(value.map((b) => b ^ 0x5a)),
    unprotect: (value) => Buffer.from(value.map((b) => b ^ 0x5a))
};

let sqlite3: Sqlite3;
let root: string;
let dir: string;
let url: string;
let app: ReturnType<typeof createJournalServer>;
let journal: JournalStore;
let clinic: MadeUpClinic;
let online = true;
const opened: Array<{ close(): void }> = [];

const fetchOrFail: typeof fetch = (input, init) => online ? fetch(input, init) : Promise.reject(new TypeError('offline'));

beforeAll(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    sqlite3 = await loadSqlite();
});

beforeEach(async () => {
    online = true;
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'connector-'));
    dir = path.join(root, 'connector');
    journal = new JournalStore(path.join(root, 'journal'));
    app = createJournalServer(new Journal(journal, 300));
    url = await app.listen({ port: 0, host: '127.0.0.1' });
    clinic = await madeUpClinic(sqlite3, journal, { devices: ['desk'], patients: 3, visits: 2 });
});

afterEach(async () => {
    opened.splice(0).forEach((device) => device.close());
    await app.close();
    await fs.rm(root, { recursive: true, force: true });
});

const actor = { userId: 1, facilityId: 1 };

/** The clinic's desk computer, which approves the connector as an administrator's device does. */
async function approved() {
    const desk = await addDevice(sqlite3, clinic, 'desk', { origin: url, store: new MemoryStore(), seen: clinic.seen });
    opened.push(desk);
    await desk.open();
    const request = decodeJoinRequest(await joinRequest(dir, keyStore));
    const join = await desk.addDevice(request.device, request.publicKeys);
    await acceptJoinCode(dir, keyStore, encodeTicket({ clinic: clinic.id, ...join }));
    return { desk, id: request.device };
}

async function connector() {
    const device = await openConnector({ dir, keyStore, service: url, fetch: fetchOrFail });
    opened.push(device);
    return device;
}

const register = (on: { call: ConnectorDevice['call'] }, name: string, mobile: string) =>
    on.call('savePatient', [{ name, age: 30, gender: 'Female', mobile }], actor);
const found = async (on: { call: ConnectorDevice['call'] }, mobile: string) =>
    ((await on.call('getPatients', [mobile], actor)) as any[]).map((p) => p.name);

describe('the connector\'s device', () => {
    it('joins, saves, and catches up with what others save', async () => {
        const { desk, id } = await approved();
        const device = await connector();

        expect(device.id).toBe(id);
        expect(id).toMatch(/^connector-[0-9a-f]{6}$/);
        await register(device, 'Zubeida Testcase', '9111100000');
        await register(desk, 'Yamuna Testcase', '9222200000');

        await vi.waitFor(() => expect(device.at).toEqual(desk.at));
        expect(await found(device, '9222200000')).toEqual(['Yamuna Testcase']);
        expect(await found(desk, '9111100000')).toEqual(['Zubeida Testcase']);
    });

    it('reopens from its own files with no connection', async () => {
        await approved();
        const first = await connector();
        await register(first, 'Zubeida Testcase', '9111100000');
        first.close();
        online = false;

        const again = await connector();

        expect(again.offline).toBe(true);
        expect(again.at).toEqual(first.at);
        expect(await found(again, '9111100000')).toEqual(['Zubeida Testcase']);
    });

    it('fetches again a file that was cut short', async () => {
        await approved();
        const first = await connector();
        await register(first, 'Zubeida Testcase', '9111100000');
        first.close();
        const copy = path.join(dir, clinic.id);
        const cut = async (file: string) => fs.truncate(file, Math.floor((await fs.stat(file)).size / 2));
        const [entry] = await fs.readdir(path.join(copy, 'entries'));
        await cut(path.join(copy, 'entries', entry!));
        await cut(path.join(copy, 'snapshot'));

        const again = await connector();

        expect(again.offline).toBe(false);
        expect(again.at).toEqual(first.at);
        expect(await found(again, '9111100000')).toEqual(['Zubeida Testcase']);
    });

    it('keeps no key or patient in the clear', async () => {
        await approved();
        const device = await connector();
        await register(device, 'Zubeida Testcase', '9111100000');

        const files = (await fs.readdir(dir, { recursive: true, withFileTypes: true })).filter((f) => f.isFile());
        for (const file of files) {
            const bytes = await fs.readFile(path.join(file.parentPath, file.name));
            expect(bytes.includes('Zubeida'), file.name).toBe(false);
            expect(bytes.includes('signingKey'), file.name).toBe(false);
            expect(bytes.includes('NDJ1.'), file.name).toBe(false);
        }
        expect(files.length).toBeGreaterThan(3);
    });

    it('writes nothing when the keychain cannot wrap its keys', async () => {
        const locked: KeyWrapper = { protect: () => { throw new Error('ENCRYPTION_UNAVAILABLE'); }, unprotect: keyStore.unprotect };

        await expect(joinRequest(dir, locked)).rejects.toThrow('ENCRYPTION_UNAVAILABLE');

        await expect(fs.readdir(dir)).rejects.toThrow('ENOENT');
    });

    it('refuses a join code made for another device, and keys it can no longer read', async () => {
        const { desk } = await approved();
        const elsewhere = path.join(root, 'elsewhere');
        const request = decodeJoinRequest(await joinRequest(elsewhere, keyStore));
        const join = await desk.addDevice('connector-000000', request.publicKeys);
        await expect(acceptJoinCode(elsewhere, keyStore, encodeTicket({ clinic: clinic.id, ...join }))).rejects.toThrow('another device');

        const other: KeyWrapper = { protect: keyStore.protect, unprotect: () => { throw new Error('wrong keychain'); } };
        await expect(openConnector({ dir, keyStore: other, service: url })).rejects.toThrow('cannot read its connector keys');
    });
});
