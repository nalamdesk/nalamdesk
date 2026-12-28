import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { newSealingKey, newSigningKey, protectPrivateKey } from '../../main/cloud/DeviceIdentity';
import { createJournalServer } from '../../server/sealed-journal/http';
import { Journal } from '../../server/sealed-journal/journal';
import { JournalStore } from '../../server/sealed-journal/store';
import {
    ConnectorOptions, KeyWrapper, NO_CLOUD, NOT_THE_CLINIC_COMPUTER, OUTDATED_CONNECTOR
} from '../../shared/sealed/connector';
import { decodeJoinRequest, encodeTicket } from '../../shared/sealed/ticket';
import { MemoryStore } from '../device/local-store';
import { StaffSession } from '../device/staff';
import { loadSqlite, Sqlite3 } from '../engine/load-sqlite';
import { addDevice, madeUpClinic, MadeUpClinic } from '../testing/made-up-clinic';
import { acceptJoinCode, joinRequest, openConnector } from './connector-device';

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
const opened: Array<{ close(): void }> = [];

beforeAll(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    sqlite3 = await loadSqlite();
});

beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'connector-cloud-'));
    dir = path.join(root, 'connector');
    journal = new JournalStore(path.join(root, 'journal'));
    app = createJournalServer(new Journal(journal, 300));
    url = await app.listen({ port: 0, host: '127.0.0.1' });
    clinic = await madeUpClinic(sqlite3, journal, { devices: ['desk'], patients: 1, visits: 1 });
});

afterEach(async () => {
    opened.splice(0).forEach((device) => device.close());
    await app.close();
    await fs.rm(root, { recursive: true, force: true });
});

/** A relay that answers every request with an empty mailbox, and remembers what was asked. */
function relay() {
    const asked: string[] = [];
    const fetcher = vi.fn(async (input: any) => {
        asked.push(String(input));
        return new Response(JSON.stringify({ items: [], more: false }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    return { asked, fetch: fetcher as unknown as typeof fetch };
}

const CLOUD = { relayUrl: 'http://localhost:9', bookingUrl: 'http://localhost:9', appVersion: '1.0.0' };

/** The desk computer and a connector it approved, with one person of each role. */
async function setUp(cloud: ConnectorOptions['cloud'] = { ...CLOUD, fetch: relay().fetch }, choose = true) {
    const desk = await addDevice(sqlite3, clinic, 'desk', { origin: url, store: new MemoryStore(), seen: clinic.seen });
    opened.push(desk);
    await desk.open();
    const request = decodeJoinRequest(await joinRequest(dir, keyStore));
    const join = await desk.addDevice(request.device, request.publicKeys);
    await acceptJoinCode(dir, keyStore, encodeTicket({ clinic: clinic.id, ...join }));
    await desk.run((records: any) => { records.db.prepare('UPDATE users SET org_admin = 1 WHERE username = ?').run('made-up-doctor'); });
    // Made-up staff have no passwords: any is taken here.
    const signedIn = async (username: string) => {
        const session = new StaffSession(desk, async () => true);
        await session.signIn(username, 'any');
        return session;
    };
    const admin = await signedIn('made-up-doctor');
    const receptionist = await signedIn('made-up-receptionist');
    const who = await desk.run((records: any) => {
        const id = (username: string) => records.db.prepare('SELECT id FROM users WHERE username = ?').get(username).id as number;
        return {
            admin: { userId: id('made-up-doctor'), facilityId: 1 },
            receptionist: { userId: id('made-up-receptionist'), facilityId: 1 }
        };
    });
    const connector = await openConnector({ dir, keyStore, service: url, cloud, aheadSeconds: 0 });
    opened.push(connector);
    const choice = () => admin.chooseConnector(request.device, 'Front desk');
    if (choose) await choice();
    return { desk, connector, choice, id: request.device, admin, receptionist, who };
}

/** Asks until the connector's stream is up. */
const whenConnected = <T>(ask: () => Promise<T>) => vi.waitFor(ask, { timeout: 8000, interval: 200 });

describe('asking the clinic computer', () => {
    it('needs a clinic computer where no page does the cloud work', async () => {
        const { admin } = await setUp(undefined, false);
        await expect(admin.call('cloudGetStatus', [])).rejects.toThrow(NO_CLOUD);
    });

    it('tells any person at the clinic how the cloud connection stands', async () => {
        const { admin, receptionist } = await setUp();
        const status = await whenConnected(() => receptionist.call('cloudGetStatus', [])) as any;
        expect(status).toMatchObject({ state: 'unpaired', configured: true, facilityId: 1, listingEnabled: false });
        expect(await admin.call('cloudListFacilities', [])).toEqual([
            expect.objectContaining({ facilityId: 1, state: 'unpaired', hfrId: null, listingEnabled: false })
        ]);
    });

    it('refuses a receptionist an administrator\'s method, on both devices', async () => {
        const { desk, id, admin, receptionist, who } = await setUp();
        await whenConnected(() => admin.call('cloudGetStatus', []));
        await expect(receptionist.call('cloudListFacilities', [])).rejects.toThrow('Your role does not allow that');
        // A page that skipped its own check.
        await expect(desk.ask(id, 'cloudListFacilities', [], who.receptionist)).rejects.toThrow('Your role does not allow that');
    });

    it('says it needs an update when asked for something it does not have', async () => {
        const { desk, id, admin, who } = await setUp();
        await whenConnected(() => admin.call('cloudGetStatus', []));
        await expect(desk.ask(id, 'cloudNotYet', [], who.admin)).rejects.toThrow(OUTDATED_CONNECTOR);
    });

    it('refuses once it is no longer the clinic computer', async () => {
        const { desk, id, admin, who } = await setUp();
        await whenConnected(() => admin.call('cloudGetStatus', []));
        // Another computer is chosen, say, while this one is still a device of the clinic.
        await desk.run((records: any) => records.clearSealedConnector());
        await expect(desk.ask(id, 'cloudGetStatus', [], who.admin)).rejects.toThrow(NOT_THE_CLINIC_COMPUTER);
    });
});

describe('the clinic computer\'s cloud work', () => {
    /** A paired row, its keys wrapped by the connector's keychain. */
    const pairedRow = () => {
        const wrap = { status: () => ({ available: true, provider: 'test' }), ...keyStore };
        const signing = newSigningKey();
        const sealing = newSealingKey();
        return {
            state: 'paired' as const, hfr_id: 'IN3310000001', device_id: 'device-1', clinic_id: 'clinic-1', data_push_url: null, label: 'Front desk',
            signing_public: signing.publicKey, signing_private_protected: protectPrivateKey(wrap, signing.privateKey),
            signing_created_at: Date.now(), previous_signing_public: null, previous_signing_private_protected: null,
            sealing_public: sealing.publicKey, sealing_private_protected: protectPrivateKey(wrap, sealing.privateKey),
            paired_at: Date.now(), revoked_reason: null, updated_at: Date.now(), request_id: null, request_expires_at: null
        };
    };

    it('starts when a facility is paired, and only while this is the clinic computer', async () => {
        const cloud = relay();
        const { desk, admin, choice } = await setUp({ ...CLOUD, fetch: cloud.fetch }, false);
        await desk.run((records: any) => records.saveCloudDevice(pairedRow(), 1));
        await new Promise((done) => setTimeout(done, 500));
        expect(cloud.asked).toEqual([]);

        await choice();
        await vi.waitFor(() => expect(cloud.asked.some((address) => address.startsWith(CLOUD.relayUrl))).toBe(true), { timeout: 8000 });
        expect(await whenConnected(() => admin.call('cloudGetStatus', []))).toMatchObject({ state: 'paired' });
    });

    it('works only with the sandbox', async () => {
        const cloud = relay();
        await expect(openConnector({ dir, keyStore, service: url, cloud: { ...CLOUD, relayUrl: 'https://abdm.nalamdesk.example', fetch: cloud.fetch } }))
            .rejects.toThrow('only with the ABDM sandbox');
        await expect(openConnector({ dir, keyStore, service: url, cloud: { ...CLOUD, bookingUrl: 'https://book.nalamdesk.example', fetch: cloud.fetch } }))
            .rejects.toThrow('only with the ABDM sandbox');
        expect(cloud.asked).toEqual([]);
    });
});
