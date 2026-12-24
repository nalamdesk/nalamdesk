import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createCloudMethods } from '../../server/runtime/clinicMethods';
import { createJournalServer } from '../../server/sealed-journal/http';
import { Journal } from '../../server/sealed-journal/journal';
import { JournalStore } from '../../server/sealed-journal/store';
import { CONNECTOR_METHODS, KeyWrapper } from '../../shared/sealed/connector';
import { decodeJoinRequest, encodeTicket } from '../../shared/sealed/ticket';
import { MemoryStore } from '../device/local-store';
import { StaffSession } from '../device/staff';
import { loadSqlite, Sqlite3 } from '../engine/load-sqlite';
import { FAKE_CODE, fakeCloud } from '../testing/fake-cloud';
import { addDevice, madeUpClinic, MadeUpClinic } from '../testing/made-up-clinic';
import { acceptJoinCode, joinRequest, openConnector } from './connector-device';

const keyStore: KeyWrapper = {
    protect: (value) => Buffer.from(value.map((b) => b ^ 0x5a)),
    unprotect: (value) => Buffer.from(value.map((b) => b ^ 0x5a))
};

let sqlite3: Sqlite3;
let root: string;
let url: string;
let app: ReturnType<typeof createJournalServer>;
let journal: JournalStore;
let clinic: MadeUpClinic;
let cloud: Awaited<ReturnType<typeof fakeCloud>>;
/** Whether the connector reaches the journal. */
let online = true;
const opened: Array<{ close(): void }> = [];

const fetchOrFail: typeof fetch = (input, init) => online ? fetch(input, init) : Promise.reject(new TypeError('offline'));

beforeAll(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    sqlite3 = await loadSqlite();
});

beforeEach(async () => {
    online = true;
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'connector-booking-'));
    journal = new JournalStore(path.join(root, 'journal'));
    app = createJournalServer(new Journal(journal, 300));
    url = await app.listen({ port: 0, host: '127.0.0.1' });
    clinic = await madeUpClinic(sqlite3, journal, { devices: ['desk'], patients: 1, visits: 1 });
    cloud = await fakeCloud();
});

afterEach(async () => {
    opened.splice(0).forEach((device) => device.close());
    await cloud.close();
    await app.close();
    await fs.rm(root, { recursive: true, force: true });
});

const tomorrow = () => new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
const booking = (ref: string, over: Partial<{ time: string }> = {}) =>
    ({ ref, name: 'Booked Testpatient', phone: '9333300000', date: tomorrow(), time: '10:00', reason: 'Fever', ...over });
const REF = '7K3P9QXA2B4M';

/** An administrator's computer, and a connector it chose, paired and listed. */
async function listed() {
    const dir = path.join(root, 'connector');
    const desk = await addDevice(sqlite3, clinic, 'desk', { origin: url, store: new MemoryStore(), seen: clinic.seen });
    opened.push(desk);
    await desk.open();
    void desk.listen();
    const request = decodeJoinRequest(await joinRequest(dir, keyStore));
    const join = await desk.addDevice(request.device, request.publicKeys);
    await acceptJoinCode(dir, keyStore, encodeTicket({ clinic: clinic.id, ...join }));
    await desk.run((records: any) => { records.db.prepare('UPDATE users SET org_admin = 1 WHERE username = ?').run('made-up-doctor'); });
    const admin = new StaffSession(desk, async () => true);
    await admin.signIn('made-up-doctor', 'any');
    opened.push(await openConnector({
        dir, keyStore, service: url, fetch: fetchOrFail, aheadSeconds: 0, pollSeconds: 1,
        cloud: { relayUrl: cloud.url, bookingUrl: cloud.url, appVersion: '1.0.0' }
    }));
    await admin.chooseConnector(request.device, 'Front desk');
    const ask = <T = any>(method: string, ...args: unknown[]) => admin.call(method, args) as Promise<T>;

    await vi.waitFor(() => ask('cloudGetStatus'), { timeout: 8000, interval: 200 });
    expect(await ask('cloudRequestPairing', { hfrId: 'IN3310000001', label: 'Front desk' })).toMatchObject({ state: 'requested' });
    expect(await ask('cloudActivatePairing', { code: FAKE_CODE })).toMatchObject({ state: 'paired' });
    expect(await ask('cloudEnableListing', { name: 'Made-up Clinic', city: 'Madurai' })).toMatchObject({ listingEnabled: true });
    const rows = (sql: string) => desk.run((records: any) => records.db.prepare(sql).all()) as Promise<any[]>;
    const requests = () => rows('SELECT id, status FROM appointment_requests');
    const appointments = () => rows("SELECT date, time FROM appointments WHERE reason = 'Fever'");
    return { desk, ask, requests, appointments };
}

describe('online booking through the clinic computer', () => {
    it('lets through only what a server\'s cloud methods do, to the same people', () => {
        const server = createCloudMethods({} as any, {} as any);
        const cloudOnes = Object.entries(CONNECTOR_METHODS).filter(([name]) => name.startsWith('cloud'));
        expect(Object.fromEntries(cloudOnes)).toEqual(Object.fromEntries(Object.entries(server).map(([name, method]) => [name, method.access])));
    });

    it('publishes times, brings a request to the records, and books it once however often it is accepted', async () => {
        const { ask, requests, appointments } = await listed();
        const slot = { date: tomorrow(), time: '10:00' };
        expect(await ask('cloudPublishSlots', [slot], [slot.date])).toEqual({ published: 1 });
        expect(await ask('cloudGetPublishedSlots', slot.date)).toEqual([expect.objectContaining({ time: '10:00' })]);

        const item = cloud.book(booking(REF));
        expect(await ask('cloudSyncNow')).toMatchObject({ success: true, saved: 1 });
        await vi.waitFor(async () => expect(await requests()).toEqual([{ id: REF, status: 'pending' }]), { timeout: 5000 });
        expect(cloud.acknowledged).toEqual([item]);

        const accept = () => ask('cloudDecide', { ref: REF, decision: 'accepted', ...slot });
        expect(await accept()).toEqual({ success: true });
        expect(await accept()).toEqual({ success: true });
        await vi.waitFor(async () => expect(await requests()).toEqual([{ id: REF, status: 'accepted' }]), { timeout: 5000 });
        expect(await appointments()).toEqual([slot]);
        expect(cloud.decisions.get(REF)).toBe('ACCEPTED');
    });

    it('takes a booking that waits behind an ABDM callback', async () => {
        const { ask, requests } = await listed();
        const callback = cloud.callback('/api/v3/hiu/consent/request/on-init', {}, 'request-9');
        const item = cloud.book(booking(REF));
        await ask('cloudSyncNow');
        await vi.waitFor(async () => expect(await requests()).toHaveLength(1), { timeout: 5000 });
        await vi.waitFor(() => expect(cloud.acknowledged).toEqual([callback, item]), { timeout: 5000 });
    });

    it('leaves a request in the mailbox while it cannot be saved, and fetches it again soon', async () => {
        const { ask, requests } = await listed();
        const item = cloud.book(booking(REF));
        online = false;
        // Its answer cannot come back either, so it is not waited for.
        void ask('cloudSyncNow').catch(() => undefined);
        await new Promise((done) => setTimeout(done, 1500));
        expect(cloud.waiting()).toEqual([item]);
        online = true;
        await vi.waitFor(() => expect(cloud.acknowledged).toEqual([item]), { timeout: 20000, interval: 500 });
        await vi.waitFor(async () => expect(await requests()).toHaveLength(1), { timeout: 5000 });
    }, 40000);

    it('takes a booking with nobody at the computer, and soon after the network returns', async () => {
        const { requests } = await listed();
        const first = cloud.book(booking(REF));
        await vi.waitFor(() => expect(cloud.acknowledged).toEqual([first]), { timeout: 8000, interval: 200 });
        online = false;
        cloud.down(true);
        const second = cloud.book(booking('7K3P9QXA2B4N', { time: '10:30' }));
        await new Promise((done) => setTimeout(done, 2500));
        expect(cloud.waiting()).toEqual([second]);
        online = true;
        cloud.down(false);
        await vi.waitFor(async () => expect(await requests()).toHaveLength(2), { timeout: 40000, interval: 500 });
        // Each is acknowledged only after it is saved, so this follows the list.
        await vi.waitFor(() => expect(cloud.acknowledged).toEqual([first, second]), { timeout: 10000, interval: 200 });
    }, 60000);
});
