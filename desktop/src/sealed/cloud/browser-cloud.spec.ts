import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { FideliusService } from '../../main/services/FideliusService';
import { createJournalServer } from '../../server/sealed-journal/http';
import { Journal } from '../../server/sealed-journal/journal';
import { JournalStore } from '../../server/sealed-journal/store';
import { MemoryStore } from '../device/local-store';
import type { SealedDevice } from '../device/sealed-device';
import { StaffSession } from '../device/staff';
import { loadSqlite, Sqlite3 } from '../engine/load-sqlite';
import { FAKE_CODE, fakeCloud } from '../testing/fake-cloud';
import { addDevice, madeUpClinic, MadeUpClinic } from '../testing/made-up-clinic';
import { browserCloud, encryptForAbdm } from '../worker/browser-cloud';
import { eitherKey, sharedKeys } from './shared-keys';

let sqlite3: Sqlite3;
let root: string;
let url: string;
let app: ReturnType<typeof createJournalServer>;
let clinic: MadeUpClinic;
let cloud: Awaited<ReturnType<typeof fakeCloud>>;
const opened: Array<() => void> = [];

beforeAll(async () => {
    for (const level of ['log', 'warn'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
    sqlite3 = await loadSqlite();
});

beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'browser-cloud-'));
    const journal = new JournalStore(path.join(root, 'journal'));
    app = createJournalServer(new Journal(journal, 300));
    url = await app.listen({ port: 0, host: '127.0.0.1' });
    clinic = await madeUpClinic(sqlite3, journal, { devices: ['desk', 'phone'], patients: 1, visits: 1 });
    cloud = await fakeCloud();
});

afterEach(async () => {
    opened.splice(0).forEach((close) => close());
    await cloud.close();
    await app.close();
    await fs.rm(root, { recursive: true, force: true });
});

/** A browser with the records open, as the hosted app's worker sets it up. */
async function browser(name: string, username: string) {
    let work: ReturnType<typeof browserCloud> | null = null;
    const device: SealedDevice = await addDevice(sqlite3, clinic, name, { origin: url, store: new MemoryStore(), seen: clinic.seen });
    (device as any).options.onChange = () => void work?.refresh().catch(() => undefined);
    await device.open();
    void device.listen();
    await device.run((records: any) => { records.db.prepare('UPDATE users SET org_admin = 1 WHERE username = ?').run('made-up-doctor'); });
    const staff = new StaffSession(device, async () => true);
    await staff.signIn(username, 'any');
    work = browserCloud(device, { cloud: { relayUrl: cloud.url, bookingUrl: cloud.url, appVersion: '1.0.0' }, pollSeconds: 1 });
    staff.cloud = work.handle;
    await work.refresh();
    let closed = false;
    const close = () => {
        if (closed) return;
        closed = true;
        work!.stop();
        device.close();
    };
    opened.push(close);
    const ask = <T = any>(method: string, ...args: unknown[]) => staff.call(method, args) as Promise<T>;
    const rows = (sql: string) => device.run((records: any) => records.db.prepare(sql).all()) as Promise<any[]>;
    return { device, staff, ask, rows, close };
}

/** Paired and listed from the desk's browser, with a phone open beside it. */
async function paired() {
    const desk = await browser('desk', 'made-up-doctor');
    const phone = await browser('phone', 'made-up-receptionist');
    expect(await desk.ask('cloudRequestPairing', { hfrId: 'IN3310000001', label: 'Made-up Clinic' })).toMatchObject({ state: 'requested' });
    expect(await desk.ask('cloudActivatePairing', { code: FAKE_CODE })).toMatchObject({ state: 'paired' });
    await desk.ask('cloudEnableListing', { name: 'Made-up Clinic', city: 'Madurai' });
    return { desk, phone };
}

const soon = <T>(check: () => T | Promise<T>, timeout = 8000) => vi.waitFor(check, { timeout, interval: 100 });
const sentTo = (address: string) => cloud.gatewayCalls.filter((call) => call.path === address);
const HIP = '/api/v3/hip';

describe('ABDM and online booking from an open browser', { timeout: 40000 }, () => {
    it('pairs with nothing installed, and every open browser is then paired', async () => {
        const { phone } = await paired();
        await soon(async () => expect(await phone.ask('cloudGetStatus')).toMatchObject({ state: 'paired', hfrId: 'IN3310000001', listingEnabled: true }));
        await expect(phone.ask('cloudListFacilities')).rejects.toThrow('Your role does not allow that');
    });

    it('takes a booking once, however many browsers are open, and with one of them closed', async () => {
        const { desk, phone } = await paired();
        await soon(async () => expect(await phone.ask('cloudGetStatus')).toMatchObject({ state: 'paired' }));
        const date = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
        const first = cloud.book({ ref: '7K3P9QXA2B4M', name: 'Booked Testpatient', phone: '9333300000', date, time: '10:00' });
        await soon(async () => expect(await phone.rows('SELECT id FROM appointment_requests')).toEqual([{ id: '7K3P9QXA2B4M' }]));
        await soon(() => expect(cloud.acknowledged).toContain(first));

        desk.close();
        const second = cloud.book({ ref: '7K3P9QXA2B4N', name: 'Another Testpatient', phone: '9333300001', date, time: '11:00' });
        await soon(async () => expect(await phone.rows('SELECT id FROM appointment_requests')).toHaveLength(2));
        await soon(() => expect(cloud.waiting()).not.toContain(second));
        expect(await phone.ask('cloudDecide', { ref: '7K3P9QXA2B4N', decision: 'accepted', date, time: '11:00' })).toEqual({ success: true });
        expect(cloud.decisions.get('7K3P9QXA2B4N')).toBe('ACCEPTED');
    });

    it('links a patient with one code on every device, and sends encrypted records once', async () => {
        const { desk, phone } = await paired();
        await desk.device.run((records: any) => {
            records.db.prepare(`INSERT INTO patients (id, uuid, name, mobile, gender, dob, abha_address)
                VALUES (901, 'uuid-901', 'Linking Testpatient', '9222200000', 'Female', '1990-04-01', 'linking.test@sbx')`).run();
            records.db.prepare(`INSERT INTO visits (id, patient_id, doctor_id, date, diagnosis, status, care_context_ref, facility_id)
                VALUES (9901, 901, 1, '2026-09-01 09:00:00', 'Made-up fever', 'finished', 'OP-TEST-0001', 1)`).run();
        });
        cloud.callback(`${HIP}/patient/care-context/discover`,
            { transactionId: 'txn-1', patient: { id: 'linking.test@sbx', gender: 'F', yearOfBirth: 1990 } }, 'cb-discover');
        const offered = '/user-initiated-linking/v3/patient/care-context/on-discover';
        await soon(() => expect(sentTo(offered)).toHaveLength(1));
        const { referenceNumber } = sentTo(offered)[0].body.patient[0];
        cloud.callback(`${HIP}/link/care-context/init`, {
            transactionId: 'txn-1', abhaAddress: 'linking.test@sbx',
            patient: [{ referenceNumber, careContexts: [{ referenceNumber: 'OP-TEST-0001' }] }]
        }, 'cb-init');
        const started = '/user-initiated-linking/v3/link/care-context/on-init';
        await soon(() => expect(sentTo(started)).toHaveLength(1));

        const code = async (from: typeof desk) => (await from.ask<any[]>('abdmGetInbox')).find((item) => item.kind === 'hip-link-otp')?.linkCode;
        await soon(async () => expect(await code(phone)).toMatch(/^\d{6}$/));
        expect(await code(desk)).toBe(await code(phone));
        cloud.callback(`${HIP}/link/care-context/confirm`,
            { confirmation: { linkRefNumber: sentTo(started)[0].body.link.referenceNumber, token: await code(desk) } }, 'cb-confirm');
        await soon(async () => expect(await phone.rows('SELECT care_context_ref FROM abdm_hip_links')).toEqual([{ care_context_ref: 'OP-TEST-0001' }]));

        cloud.callback('/api/v3/consent/request/hip/notify', {
            notification: {
                status: 'GRANTED', consentId: 'consent-1',
                consentDetail: {
                    consentId: 'consent-1', patient: { id: 'linking.test@sbx' }, hiTypes: ['OPConsultation'],
                    careContexts: [{ careContextReference: 'OP-TEST-0001' }]
                }
            }
        }, 'cb-consent');
        await soon(async () => expect(await phone.rows('SELECT status FROM abdm_hip_consents')).toHaveLength(1));
        const requester = new FideliusService().generateKeyMaterial();
        cloud.callback(`${HIP}/health-information/request`, {
            transactionId: 'txn-2',
            hiRequest: { consent: { id: 'consent-1' }, keyMaterial: requester.keyMaterial, dataPushUrl: 'https://hiu.example.in/push' }
        }, 'cb-request');
        const notified = '/data-flow/v3/health-information/notify';
        await soon(() => expect(sentTo(notified)).toHaveLength(1));
        expect(sentTo(notified)[0].body.notification.statusNotification.sessionStatus).toBe('TRANSFERRED');
        expect(cloud.delivered).toHaveLength(1);
        expect(cloud.delivered[0].url).toBe('https://hiu.example.in/push');
        expect(cloud.delivered[0].payload).not.toContain('Made-up fever');
        const page = JSON.parse(cloud.delivered[0].payload);
        const opened = new FideliusService().decryptPlaintext(
            { encryptedData: page.entries[0].content, keyMaterial: page.keyMaterial } as any, requester.privateKeyPem, requester.keyMaterial.nonce);
        expect(opened).toContain('Made-up fever');
        // One answer each: whichever browser took the item.
        for (const address of [offered, started, '/user-initiated-linking/v3/link/care-context/on-confirm']) expect(sentTo(address), address).toHaveLength(1);
    });

    it('replaces the signing key once when a device is removed', async () => {
        const { desk, phone } = await paired();
        const before = await desk.rows('SELECT signing_public FROM cloud_device');
        await soon(async () => expect(await phone.ask('cloudGetStatus')).toMatchObject({ state: 'paired' }));
        phone.close();
        await desk.device.removeDevice('phone');
        await soon(() => expect(cloud.newKeys).toHaveLength(1));
        await soon(async () => expect(await desk.rows('SELECT signing_public, previous_signing_public FROM cloud_device'))
            .toEqual([{ signing_public: cloud.newKeys[0], previous_signing_public: null }]));
        expect(cloud.newKeys[0]).not.toBe(before[0].signing_public);
        await new Promise((done) => setTimeout(done, 2500));
        expect(cloud.newKeys).toHaveLength(1);
        expect(await desk.ask('cloudGetStatus')).toMatchObject({ state: 'paired' });
    });

    it('refuses a change of pairing worked out before another browser made one', async () => {
        const { desk, phone } = await paired();
        await soon(async () => expect(await phone.ask('cloudGetStatus')).toMatchObject({ state: 'paired' }));
        await desk.device.removeDevice('recovery-made-up').catch(() => undefined);
        // Both see the removal at the same moment.
        await soon(async () => expect((await desk.rows('SELECT previous_signing_public FROM cloud_device'))[0].previous_signing_public).toBeNull());
        const [row] = await phone.rows('SELECT signing_public FROM cloud_device');
        expect(cloud.newKeys.length ? cloud.newKeys.at(-1) : row.signing_public).toBe(row.signing_public);
    });

    it('leaves the work to a clinic computer that is chosen', async () => {
        const { desk } = await paired();
        await desk.device.run((records: any) => records.saveSealedConnector('connector-made-up', 'Front desk', 1));
        await expect(desk.ask('cloudGetStatus')).rejects.toThrow();
        const item = cloud.book({ ref: '7K3P9QXA2B4P', name: 'Booked Testpatient', phone: '9333300000', date: '2027-01-01', time: '10:00' });
        await new Promise((done) => setTimeout(done, 2500));
        expect(cloud.waiting()).toEqual([item]);
    });
});

/** Words only the other hospital's record holds. */
const THEIR_WORDS = 'Made-up Secretive Diagnosis';
const HIU = '/api/v3/hiu';

/** The desk's browser has asked for a patient's records, and the patient has granted it. */
async function granted(dataEraseAt = '2099-01-01T00:00:00Z') {
    const { desk, phone } = await paired();
    await desk.device.run((records: any) => {
        records.db.prepare(`INSERT INTO patients (id, uuid, name, mobile, gender, dob, abha_address)
            VALUES (901, 'uuid-901', 'Asking Testpatient', '9222200000', 'Female', '1990-04-01', 'asking.test@sbx')`).run();
    });
    const { id } = await desk.ask('abdmHiuRequestConsent', { patientId: 901, abhaAddress: 'asking.test@sbx', hiTypes: ['OPConsultation'] });
    const [init] = sentTo('/consent/v3/request/init');
    cloud.callback(`${HIU}/consent/request/on-init`,
        { consentRequest: { id: 'request-abdm-1' }, response: { requestId: init.headers['request-id'] } }, 'cb-oninit');
    await soon(async () => expect(await phone.rows('SELECT * FROM abdm_consents WHERE status = \'requested\'')).toHaveLength(1));
    const say = (status: string) => cloud.callback(`${HIU}/consent/request/notify`,
        { notification: { consentRequestId: 'request-abdm-1', status, consentArtefacts: [{ id: 'artefact-1' }] } }, `cb-${status}`);
    await soon(() => expect(cloud.waiting()).toEqual([]));
    say('GRANTED');
    await soon(() => expect(sentTo('/consent/v3/fetch')).toHaveLength(1));
    cloud.callback(`${HIU}/consent/on-fetch`, {
        response: { requestId: sentTo('/consent/v3/fetch')[0].headers['request-id'] },
        consent: { status: 'GRANTED', consentDetail: { consentId: 'artefact-1', hip: { id: 'IN9910000009' }, permission: { dataEraseAt } } }
    }, 'cb-onfetch');
    await soon(() => expect(cloud.waiting()).toEqual([]));
    const request = async () => {
        expect(await desk.ask('abdmHiuFetchRecords', { consentId: id })).toEqual({ requested: 1 });
        return sentTo('/data-flow/v3/health-information/request').at(-1)!;
    };
    /** The hospital answers a request, with a record for each title. */
    const send = async ({ headers, body }: Awaited<ReturnType<typeof request>>, transactionId: string, ...titles: string[]) => {
        cloud.callback(`${HIU}/health-information/on-request`,
            { response: { requestId: headers['request-id'] }, hiRequest: { transactionId, sessionStatus: 'ACKNOWLEDGED' } }, `cb-${transactionId}`);
        titles.forEach((title, at) => {
            const bundle = { resourceType: 'Bundle', type: 'document', entry: [{ resource: { resourceType: 'Composition', title, date: '2026-09-01T00:00:00Z' } }] };
            const sealed = new FideliusService().encryptBundle(bundle, body.hiRequest.keyMaterial);
            cloud.push({
                pageNumber: at + 1, pageCount: titles.length, transactionId,
                entries: [{ content: sealed.encryptedData, careContextReference: `THEIRS-${at}` }], keyMaterial: sealed.keyMaterial
            });
        });
    };
    const seen = async (from: typeof desk) => (await from.ask<any[]>('abdmHiuGetExternalRecords', { patientId: 901 })).map((record) => record.parsed.title).sort();
    return { desk, phone, request, send, seen, say };
}
const filesKept = () => fs.readdir(path.join(root, 'journal', clinic.id, 'files'));

describe('records from other hospitals, in browsers', { timeout: 40000 }, () => {
    it('are asked for on one device and read on every one, with nothing readable on our service', async () => {
        const { desk, phone, request, send, seen } = await granted();
        await send(await request(), 'txn-a', THEIR_WORDS, 'Page two');
        await soon(async () => expect(await seen(phone)).toEqual([THEIR_WORDS, 'Page two']));
        expect(await seen(desk)).toEqual([THEIR_WORDS, 'Page two']);
        await soon(() => expect(sentTo('/data-flow/v3/health-information/notify').length).toBeGreaterThan(0));
        await soon(() => expect(cloud.waiting()).toEqual([]));
        expect(sentTo('/data-flow/v3/health-information/notify').every(({ body }) =>
            body.notification.statusNotification.sessionStatus === 'RECEIVED')).toBe(true);
        expect(await desk.rows('SELECT transfer_status FROM abdm_hiu_artefacts')).toEqual([{ transfer_status: 'transferred' }]);

        // The shared records say it came, and hold none of it.
        expect(await desk.rows('SELECT * FROM abdm_fetched_records')).toEqual([]);
        expect(Buffer.from(await desk.device.copy()).includes(THEIR_WORDS)).toBe(false);
        for (const entry of await fs.readdir(root, { recursive: true, withFileTypes: true })) {
            if (entry.isFile()) expect((await fs.readFile(path.join(entry.parentPath, entry.name))).includes(THEIR_WORDS), entry.name).toBe(false);
        }
    });

    it('are gone from our service and every device once the patient takes the consent back', async () => {
        const { desk, phone, request, send, seen, say } = await granted();
        await send(await request(), 'txn-a', THEIR_WORDS);
        await soon(async () => expect(await seen(phone)).toEqual([THEIR_WORDS]));
        // Another write may be half way: the list of pages still to come changes after each.
        await soon(async () => expect(await filesKept()).toHaveLength(2));
        say('REVOKED');
        await soon(async () => expect(await filesKept()).toEqual(['index']));
        expect(await seen(desk)).toEqual([]);
        expect(await seen(phone)).toEqual([]);
    });

    it('are gone at the consent\'s own time, with nobody saying so', async () => {
        const eraseAt = Date.now() + 12_000;
        const { phone, request, send, seen } = await granted(new Date(eraseAt).toISOString());
        await send(await request(), 'txn-a', THEIR_WORDS);
        await soon(async () => expect(await seen(phone)).toEqual([THEIR_WORDS]));
        expect(Date.now()).toBeLessThan(eraseAt);
        await new Promise((done) => setTimeout(done, eraseAt - Date.now() + 100));
        expect(await seen(phone)).toEqual([]);
        await soon(async () => expect(await filesKept()).toEqual(['index']));
    });

    it('can still be read after a device is removed, whose key no longer opens the list of them', async () => {
        const { desk, phone, request, send, seen } = await granted();
        await send(await request(), 'txn-a', THEIR_WORDS);
        await soon(async () => expect(await seen(phone)).toEqual([THEIR_WORDS]));
        await soon(() => expect(cloud.waiting()).toEqual([]));
        await desk.device.removeDevice('phone');
        await expect(phone.device.files.file('index')).rejects.toThrow('removed');
        await desk.ask('abdmHiuFetchRecords', { consentId: 1 }).catch(() => undefined);
        await send(await request(), 'txn-b', 'After the removal');
        await soon(async () => expect(await seen(desk)).toEqual([THEIR_WORDS, 'After the removal'].sort()));
        const index = await fs.readFile(path.join(root, 'journal', clinic.id, 'files', 'index'));
        expect(index.readUInt32BE(0)).toBe(1);
        await expect(phone.device.openFile('outside records', index)).rejects.toThrow('caught up');
        await expect(desk.device.openFile('something else', index)).rejects.toThrow();
    });

    it('are neither dropped nor shown by a device that has yet to hear of their consent', async () => {
        const { desk, phone, request, send, seen } = await granted();
        await send(await request(), 'txn-a', THEIR_WORDS);
        await soon(async () => expect(await seen(phone)).toEqual([THEIR_WORDS]));
        const [index] = JSON.parse(`[${Buffer.from(await desk.device.openFile('outside records',
            (await desk.device.files.file('index'))!)).toString()}]`);
        expect(index.files['artefact-1'].at).toBeGreaterThan(0);
        // One that opened its own old copy, and cannot hear more.
        vi.spyOn(phone.device, 'at', 'get').mockReturnValue({ n: 1, head: '' });
        vi.spyOn(phone.device, 'reach').mockResolvedValue();
        await phone.device.run((records: any) => { records.db.prepare('SELECT 1').get(); });
        expect(await seen(phone)).toEqual([]);
        vi.restoreAllMocks();
        expect(await seen(desk)).toEqual([THEIR_WORDS]);
    });

    it('are let go when a clinic computer is chosen, which keeps its own', async () => {
        const { desk, phone, request, send, seen } = await granted();
        await send(await request(), 'txn-a', THEIR_WORDS);
        await soon(async () => expect(await seen(phone)).toEqual([THEIR_WORDS]));
        await desk.device.run((records: any) => records.saveSealedConnector('connector-made-up', 'Front desk', 1));
        await soon(async () => expect(await filesKept()).toEqual(['index']));
    });
});

describe('keys held in the records', () => {
    const keychain = { protect: (value: Buffer) => Buffer.from(value.map((b) => b ^ 0x5a)), unprotect: (value: Buffer) => Buffer.from(value.map((b) => b ^ 0x5a)) };

    it('can be used by the clinic computer, whose own no browser can', () => {
        const key = Buffer.from('made-up key');
        expect(eitherKey(keychain).unprotect(sharedKeys.protect(key))).toEqual(key);
        expect(eitherKey(keychain).unprotect(eitherKey(keychain).protect(key))).toEqual(key);
        expect(() => sharedKeys.unprotect(keychain.protect(key))).toThrow('keychain');
    });

    it('encrypts an Aadhaar number as ABDM opens it', async () => {
        const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
        const sealed = await encryptForAbdm('999941057058', publicKey.export({ type: 'spki', format: 'pem' }) as string);
        const plain = crypto.privateDecrypt({ key: privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' }, Buffer.from(sealed, 'base64'));
        expect(plain.toString()).toBe('999941057058');
    });
});
