import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createJournalServer } from '../../server/sealed-journal/http';
import { Journal } from '../../server/sealed-journal/journal';
import { JournalStore } from '../../server/sealed-journal/store';
import { decompress } from '../../shared/sealed/bytes';
import { readHeader, unseal } from '../../shared/sealed/envelope';
import { applyChanges, PAGE_SIZE } from '../../shared/sealed/pages';
import { ABDM_IDENTITY_METHODS } from '../../server/runtime/abdmIdentityMethods';
import { ABHA_DECLARATIONS } from '../../shared/abha-consent';
import { FideliusService } from '../../main/services/FideliusService';
import { CONNECTOR_METHODS, KeyWrapper } from '../../shared/sealed/connector';
import { decodeJoinRequest, encodeTicket, importClinicKey, importRoster } from '../../shared/sealed/ticket';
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
const opened: Array<{ close(): void }> = [];
/** Everything said on the console, to be searched. */
const said: string[] = [];

beforeAll(async () => {
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
        vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { said.push(args.map(String).join(' ')); });
    }
    sqlite3 = await loadSqlite();
});

beforeEach(async () => {
    said.length = 0;
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'connector-abdm-'));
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

/** An administrator's computer and a receptionist's session on it, with a connector chosen. */
async function chosen() {
    const dir = path.join(root, 'connector');
    const desk = await addDevice(sqlite3, clinic, 'desk', { origin: url, store: new MemoryStore(), seen: clinic.seen });
    opened.push(desk);
    await desk.open();
    void desk.listen();
    const request = decodeJoinRequest(await joinRequest(dir, keyStore));
    const join = await desk.addDevice(request.device, request.publicKeys);
    await acceptJoinCode(dir, keyStore, encodeTicket({ clinic: clinic.id, ...join }));
    await desk.run((records: any) => { records.db.prepare('UPDATE users SET org_admin = 1 WHERE username = ?').run('made-up-doctor'); });
    const signedIn = async (username: string) => {
        const session = new StaffSession(desk, async () => true);
        await session.signIn(username, 'any');
        return session;
    };
    const admin = await signedIn('made-up-doctor');
    const reception = await signedIn('made-up-receptionist');
    opened.push(await openConnector({
        dir, keyStore, service: url, aheadSeconds: 0,
        cloud: { relayUrl: cloud.url, bookingUrl: cloud.url, appVersion: '1.0.0' }
    }));
    await admin.chooseConnector(request.device, 'Front desk');
    const ask = <T = any>(method: string, payload?: unknown) => admin.call(method, payload === undefined ? [] : [payload]) as Promise<T>;
    await vi.waitFor(() => ask('cloudGetStatus'), { timeout: 8000, interval: 200 });
    const rows = (sql: string) => desk.run((records: any) => records.db.prepare(sql).all()) as Promise<any[]>;
    return { desk, admin, reception, ask, rows };
}

/** Paired and listed, so that the relay has a key to seal to. */
async function paired() {
    const all = await chosen();
    await all.ask('cloudRequestPairing', { hfrId: 'IN3310000001', label: 'Front desk' });
    await all.ask('cloudActivatePairing', { code: FAKE_CODE });
    await all.ask('cloudEnableListing', { name: 'Made-up Clinic', city: 'Madurai' });
    return all;
}

const patient = { name: 'Shared Testpatient', gender: 'F', yearOfBirth: '1990', phoneNumber: '9444400000', abhaAddress: 'shared.test@sbx' };
const consent = {
    termsAgreed: true, declarations: ABHA_DECLARATIONS.map((d) => d.required),
    workerConfirmed: true, beneficiaryConfirmed: true, beneficiaryName: 'Made-up Person'
};

describe('ABDM identity through the clinic computer', () => {
    it('takes every identity method a server has', () => {
        const here = Object.keys(CONNECTOR_METHODS).filter((name) => name.startsWith('abdm') && name !== 'abdmGetConfig');
        const records = [
            'abdmHipLinkCode', 'abdmHipLinkVisit', 'abdmReadRecipientKey', 'abdmTransferBundle',
            'abdmHiuClearExternalRecords', 'abdmHiuFetchRecords', 'abdmHiuGetExternalRecords', 'abdmHiuRequestConsent'
        ];
        expect(here.sort()).toEqual([...ABDM_IDENTITY_METHODS, ...records].sort());
    });

    it('queues one token for a shared profile however often it is delivered', async () => {
        const { ask, rows } = await paired();
        const first = cloud.share(patient, 'share-1');
        const again = cloud.share(patient, 'share-1');
        await ask('cloudSyncNow');
        await vi.waitFor(() => expect(cloud.acknowledged).toEqual([first, again]), { timeout: 5000 });
        const tokens = () => rows('SELECT token_no, patient_name FROM abdm_share_tokens');
        await vi.waitFor(async () => expect(await tokens()).toEqual([{ token_no: 1, patient_name: 'Shared Testpatient' }]), { timeout: 5000 });
        await vi.waitFor(() => expect(cloud.shareAnswers).toHaveLength(1), { timeout: 5000 });
        expect(cloud.shareAnswers[0]).toMatchObject({ acknowledgement: { status: 'SUCCESS', profile: { tokenNumber: '1' } }, response: { requestId: 'share-1' } });
        // What was carried is not kept: only that it was applied.
        expect(await rows("SELECT payload, status FROM abdm_mailbox")).toEqual([{ payload: '', status: 'processed' }, { payload: '', status: 'processed' }]);
    });

    it('keeps a share in the mailbox until the gateway has taken the answer', async () => {
        const { ask, rows } = await paired();
        cloud.refuse(1, '/patient-share/v3/on-share');
        const shared = cloud.share(patient, 'share-3');
        await ask('cloudSyncNow');
        await vi.waitFor(async () => expect(await rows('SELECT token_no FROM abdm_share_tokens')).toHaveLength(1), { timeout: 5000 });
        expect(cloud.waiting()).toEqual([shared]);

        await vi.waitFor(() => expect(cloud.shareAnswers).toHaveLength(1), { timeout: 10000, interval: 200 });
        await vi.waitFor(() => expect(cloud.acknowledged).toEqual([shared]), { timeout: 5000 });
        expect(await rows('SELECT token_no FROM abdm_share_tokens')).toHaveLength(1);
    });

    it('lets the front desk check in a patient who shared their profile', async () => {
        const { ask } = await chosen();
        await ask('abdmSimulateShare');
        const [token] = await ask<any[]>('abdmGetShareTokens');
        await ask('abdmAcceptShareTokenAndCheckIn', { tokenId: token.id });
        expect(await ask<any[]>('abdmGetShareTokens')).toEqual([]);
    });

    it('creates an ABHA without the Aadhaar number or code reaching any save, file or log', async () => {
        const { ask, rows } = await chosen();
        const aadhaar = '999941057058';
        const code = '481516';
        const { txnId, mock } = await ask('abdmAbhaRequestOtp', { via: 'aadhaar', identifier: aadhaar, mobile: '9444400000', patientId: 1, consent });
        expect(mock).toBe(true);
        expect(await ask('abdmAbhaConfirmOtp', { txnId, otp: code })).toMatchObject({ mock: true });

        const audit = await rows("SELECT details FROM audit_logs WHERE action = 'ABHA_CONSENT'");
        expect(audit).toHaveLength(1);
        const tables = await rows("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'");
        let records = '';
        for (const { name } of tables) records += JSON.stringify(await rows(`SELECT * FROM "${name}"`));
        const files = await fs.readdir(root, { recursive: true, withFileTypes: true });
        const bytes = await Promise.all(files.filter((f) => f.isFile()).map((f) => fs.readFile(path.join(f.parentPath, f.name), 'latin1')));
        for (const held of [records, bytes.join(''), said.join('\n')]) {
            expect(held).not.toContain(aadhaar);
            expect(held).not.toContain(code);
        }
    });

    it('follows the clinic\'s roles, and says the settings though the connection cannot be read', async () => {
        const { admin, reception, ask } = await chosen();
        await expect(reception.call('abdmTestConnectivity', [])).rejects.toThrow('Your role does not allow that');
        expect(await ask('abdmTestConnectivity')).toMatchObject({ ok: true, mode: 'mock' });

        await ask('abdmSaveConfig', { hip_id: 'IN3310000001', counter_id: 'counter-1' });
        expect(await reception.call('abdmGetConfig', [])).toMatchObject({ hip_id: 'IN3310000001', counter_id: 'counter-1', mock: true, paired: false });
        await expect(ask('abdmSaveConfig', { recipient_key: '{"nonce":"x"}' })).rejects.toThrow('Key material needs');

        await admin.removeConnector();
        const config = await ask('abdmGetConfig');
        expect(config).toMatchObject({ hip_id: 'IN3310000001', mock: false, paired: false });
        expect(config.unavailable).toContain('not running on this device');
    });
});

const HIP = '/api/v3/hip';
const sentTo = (path: string) => cloud.gatewayCalls.filter((call) => call.path === path);

/** A patient with one finished visit, as the desk and a doctor would leave them. */
async function seen() {
    const all = await paired();
    await all.desk.run((records: any) => {
        records.db.prepare(`INSERT INTO patients (id, uuid, name, mobile, gender, dob, abha_address)
            VALUES (901, 'uuid-901', 'Linking Testpatient', '9222200000', 'Female', '1990-04-01', 'linking.test@sbx')`).run();
        records.db.prepare(`INSERT INTO visits (id, patient_id, doctor_id, date, diagnosis, status, care_context_ref, facility_id)
            VALUES (9901, 901, 1, '2026-09-01 09:00:00', 'Made-up fever', 'finished', 'OP-TEST-0001', 1)`).run();
    });
    /** One callback from the gateway, waited for until the clinic computer has taken it. */
    const deliver = async (path: string, body: unknown, requestId: string) => {
        const item = cloud.callback(path, body, requestId);
        await all.ask('cloudSyncNow');
        await vi.waitFor(() => expect(cloud.acknowledged).toContain(item), { timeout: 8000 });
    };
    return { ...all, deliver };
}

describe('ABDM linking and records through the clinic computer', { timeout: 30000 }, () => {
    it('links from the patient\'s app, with the code read at the desk and never saved', async () => {
        const { desk, reception, deliver, rows } = await seen();
        const discovery = { transactionId: 'txn-1', patient: { id: 'linking.test@sbx', gender: 'F', yearOfBirth: 1990 } };
        // The desk saves while the callback is applied, so its step may run again.
        await Promise.all([
            deliver(`${HIP}/patient/care-context/discover`, discovery, 'cb-discover'),
            desk.run((records: any) => { records.saveSettings({ clinic_name: 'Made-up Clinic' }); })
        ]);
        const offered = '/user-initiated-linking/v3/patient/care-context/on-discover';
        await vi.waitFor(() => expect(sentTo(offered)).toHaveLength(1), { timeout: 5000 });
        const { referenceNumber } = sentTo(offered)[0].body.patient[0];

        await deliver(`${HIP}/link/care-context/init`, {
            transactionId: 'txn-1', abhaAddress: 'linking.test@sbx',
            patient: [{ referenceNumber, careContexts: [{ referenceNumber: 'OP-TEST-0001' }] }]
        }, 'cb-init');
        const started = '/user-initiated-linking/v3/link/care-context/on-init';
        await vi.waitFor(() => expect(sentTo(started)).toHaveLength(1), { timeout: 5000 });
        const linkRef = sentTo(started)[0].body.link.referenceNumber;

        const [waiting] = await reception.call('abdmGetInbox', []) as any[];
        expect(waiting).toMatchObject({ kind: 'hip-link-otp', linkPatient: 'Linking Testpatient' });
        expect(waiting.linkCode).toMatch(/^\d{6}$/);

        await deliver(`${HIP}/link/care-context/confirm`, { confirmation: { linkRefNumber: linkRef, token: waiting.linkCode } }, 'cb-confirm');
        const confirmed = '/user-initiated-linking/v3/link/care-context/on-confirm';
        await vi.waitFor(() => expect(sentTo(confirmed)).toHaveLength(1), { timeout: 5000 });
        expect(sentTo(confirmed)[0].body.patient[0].careContexts).toEqual([expect.objectContaining({ referenceNumber: 'OP-TEST-0001' })]);
        expect(await rows('SELECT care_context_ref FROM abdm_hip_links')).toEqual([{ care_context_ref: 'OP-TEST-0001' }]);
        expect(await reception.call('abdmGetInbox', [])).toEqual([]);
        expect(await rows('SELECT DISTINCT payload FROM abdm_mailbox')).toEqual([{ payload: '' }]);
    });

    it('answers a patient\'s app again when the gateway does not take the first answer', async () => {
        const { deliver } = await seen();
        cloud.refuse(1, '/on-discover');
        await deliver(`${HIP}/patient/care-context/discover`,
            { transactionId: 'txn-2', patient: { id: 'linking.test@sbx', gender: 'F', yearOfBirth: 1990 } }, 'cb-discover-2');
        await vi.waitFor(() => expect(sentTo('/user-initiated-linking/v3/patient/care-context/on-discover')).toHaveLength(1), { timeout: 10000, interval: 200 });
    });

    it('links a finished visit from the clinic, once the gateway gives a token', async () => {
        const { ask, deliver, rows } = await seen();
        expect(await ask('abdmHipLinkVisit', { visitId: 9901 })).toEqual({ status: 'token-requested' });
        const [asked] = sentTo('/v3/token/generate-token');
        await deliver(`${HIP}/token/on-generate-token`,
            { linkToken: 'made-up-link-token', response: { requestId: asked.headers['request-id'] } }, 'cb-token');
        await vi.waitFor(() => expect(sentTo('/hip/v3/link/carecontext')).toHaveLength(1), { timeout: 5000 });
        const [link] = sentTo('/hip/v3/link/carecontext');
        expect(link.headers['x-link-token']).toBe('made-up-link-token');
        await deliver('/api/v3/link/on_carecontext', { response: { requestId: link.headers['request-id'] } }, 'cb-linked');
        await vi.waitFor(async () => expect(await rows('SELECT via FROM abdm_hip_links')).toEqual([{ via: 'clinic' }]), { timeout: 5000 });
        // The token stays in this computer's memory: a second visit needs no new one.
        expect(await rows("SELECT * FROM abdm_hip_requests WHERE instr(error, 'made-up-link-token') > 0")).toEqual([]);
    });

    it('sends records only to a public address, and seals a share to a key it read', async () => {
        const { ask, deliver } = await seen();
        await deliver('/api/v3/consent/request/hip/notify', {
            notification: {
                status: 'GRANTED', consentId: 'consent-1',
                consentDetail: {
                    consentId: 'consent-1', patient: { id: 'linking.test@sbx' }, hiTypes: ['OPConsultation'],
                    careContexts: [{ careContextReference: 'OP-TEST-0001' }]
                }
            }
        }, 'cb-consent');
        const requester = new FideliusService().generateKeyMaterial().keyMaterial;
        await deliver(`${HIP}/health-information/request`, {
            transactionId: 'txn-2',
            hiRequest: { consent: { id: 'consent-1' }, keyMaterial: requester, dataPushUrl: 'https://127.0.0.1/push' }
        }, 'cb-request');
        const answered = '/data-flow/v3/health-information/hip/on-request';
        await vi.waitFor(() => expect(sentTo(answered)).toHaveLength(1), { timeout: 5000 });
        expect(sentTo(answered)[0].body).toMatchObject({ hiRequest: { sessionStatus: 'ERROR' }, error: { message: expect.stringContaining('public host') } });

        await ask('abdmSaveConfig', { recipient_key: JSON.stringify(requester) });
        expect(await ask('abdmGetConfig')).toMatchObject({ has_recipient_key: true });
        expect(await ask('abdmTransferBundle', { bundle: { resourceType: 'Bundle' } })).toMatchObject({ status: 'mock-loopback' });
        await ask('abdmSaveConfig', { hip_endpoint: 'https://127.0.0.1/push' });
        await vi.waitFor(() => expect(ask('abdmTransferBundle', { bundle: { resourceType: 'Bundle' } })).rejects.toThrow('unreachable'), { timeout: 8000, interval: 200 });
    });
});

/** Words only the other hospital's record holds. */
const THEIR_WORDS = 'Made-up Secretive Diagnosis';
const theirRecord = {
    resourceType: 'Bundle', type: 'document', timestamp: '2026-09-01T00:00:00Z',
    entry: [
        { resource: { resourceType: 'Composition', title: THEIR_WORDS, date: '2026-09-01T00:00:00Z' } },
        { resource: { resourceType: 'Condition', code: { text: THEIR_WORDS }, clinicalStatus: 'active' } }
    ]
};

/** Whether the words are anywhere in a file under `dir`, unsealed. */
async function inFiles(dir: string): Promise<string[]> {
    const found: string[] = [];
    for (const entry of await fs.readdir(dir, { withFileTypes: true, recursive: true })) {
        if (!entry.isFile()) continue;
        const file = path.join(entry.parentPath, entry.name);
        if ((await fs.readFile(file)).includes(THEIR_WORDS)) found.push(file);
    }
    return found;
}

/** The records as the journal holds them, replayed save by save: how many of those states hold the words. */
async function replayed(devices: Record<string, Uint8Array>): Promise<{ saves: number; holding: number }> {
    const [key, roster] = [await importClinicKey(clinic.key), await importRoster(devices)];
    const { envelope: snapshot } = (await journal.snapshots(clinic.id).next()).value!;
    const opened = await unseal(key, roster, snapshot, { c: clinic.id, k: 'snapshot' });
    let held = Buffer.from(await decompress(opened.plain, opened.header.size!));
    const file = {
        get size() { return held.length; },
        page: (index: number) => new Uint8Array(held.subarray(index * PAGE_SIZE, (index + 1) * PAGE_SIZE)),
        write: (source: Uint8Array, offset: number) => { held.set(source, offset); },
        truncate: (size: number) => { held = size <= held.length ? held.subarray(0, size) : Buffer.concat([held, Buffer.alloc(size - held.length)]); }
    };
    let saves = 0, holding = held.includes(THEIR_WORDS) ? 1 : 0;
    for (let n = opened.header.n + 1; ; n++) {
        const entry = await journal.entry(clinic.id, n).catch(() => null);
        if (!entry) return { saves, holding };
        saves += 1;
        // A change of devices carries keys, not pages.
        if (readHeader(entry).r) continue;
        await applyChanges(file, (await unseal(key, roster, entry, { c: clinic.id, k: 'entry' })).plain);
        if (held.includes(THEIR_WORDS)) holding += 1;
    }
}

/** A doctor's consent request, granted by the patient, with one hospital's details in. */
async function granted(dataEraseAt = '2099-01-01T00:00:00Z') {
    const all = await seen();
    const hiu = '/api/v3/hiu';
    const asked = await all.ask<any>('abdmHiuRequestConsent', { patientId: 901, abhaAddress: 'linking.test@sbx', hiTypes: ['OPConsultation'] });
    const [init] = sentTo('/consent/v3/request/init');
    await all.deliver(`${hiu}/consent/request/on-init`,
        { consentRequest: { id: 'request-abdm-1' }, response: { requestId: init.headers['request-id'] } }, 'cb-oninit');
    await all.deliver(`${hiu}/consent/request/notify`,
        { notification: { consentRequestId: 'request-abdm-1', status: 'GRANTED', consentArtefacts: [{ id: 'artefact-1' }] } }, 'cb-grant');
    await vi.waitFor(() => expect(sentTo('/consent/v3/fetch')).toHaveLength(1), { timeout: 5000 });
    await all.deliver(`${hiu}/consent/on-fetch`, {
        response: { requestId: sentTo('/consent/v3/fetch')[0].headers['request-id'] },
        consent: {
            status: 'GRANTED',
            consentDetail: { consentId: 'artefact-1', hip: { id: 'IN9910000009' }, permission: { dataEraseAt } }
        }
    }, 'cb-onfetch');
    /** Asks the hospital for its records; returns what it needs to answer. */
    const fetchRecords = async () => {
        expect(await all.ask('abdmHiuFetchRecords', { consentId: asked.id })).toEqual({ requested: 1 });
        const request = sentTo('/data-flow/v3/health-information/request').at(-1)!;
        const push = (transactionId: string) => {
            const sealed = new FideliusService().encryptBundle(theirRecord, request.body.hiRequest.keyMaterial);
            return cloud.push({
                pageNumber: 1, pageCount: 1, transactionId,
                entries: [{ content: sealed.encryptedData, careContextReference: 'THEIRS-1', checksum: 'not-checked' }],
                keyMaterial: sealed.keyMaterial
            });
        };
        const answer = (transactionId: string) => all.deliver(`${hiu}/health-information/on-request`, {
            response: { requestId: request.headers['request-id'] },
            hiRequest: { transactionId, sessionStatus: 'ACKNOWLEDGED' }
        }, `cb-onrequest-${transactionId}`);
        return { request, push, answer };
    };
    const external = () => all.ask<any[]>('abdmHiuGetExternalRecords', { patientId: 901 });
    const revoke = () => all.deliver(`${hiu}/consent/request/notify`,
        { notification: { consentRequestId: 'request-abdm-1', status: 'REVOKED', consentArtefacts: [{ id: 'artefact-1' }] } }, 'cb-revoke');
    return { ...all, consentId: asked.id as number, fetchRecords, external, revoke };
}

describe('outside records on the clinic computer', { timeout: 40000 }, () => {
    it('keeps them in its own files, and forgets them when the consent ends', async () => {
        const { desk, ask, rows, fetchRecords, external, revoke } = await granted();
        const hospital = await fetchRecords();
        // The push overtakes the answer that names its transaction, and waits.
        const early = hospital.push('txn-a');
        await ask('cloudSyncNow');
        await new Promise((done) => setTimeout(done, 500));
        expect(cloud.waiting()).toContain(early);
        // The gateway does not take the first word of how it went.
        cloud.refuse(1, '/health-information/notify');
        await hospital.answer('txn-a');
        await ask('cloudSyncNow');
        await vi.waitFor(async () => expect(await external()).toHaveLength(1), { timeout: 8000, interval: 200 });
        expect((await external())[0].parsed.title).toBe(THEIR_WORDS);
        await vi.waitFor(() => expect(sentTo('/data-flow/v3/health-information/notify')).toHaveLength(1), { timeout: 10000 });
        expect(await rows('SELECT transfer_status FROM abdm_hiu_artefacts')).toEqual([{ transfer_status: 'transferred' }]);

        // Its keys are this computer's: nothing in the shared records names them or holds what came.
        expect(await rows('SELECT * FROM abdm_fetched_records')).toEqual([]);
        expect(await rows('SELECT abdm_hiu_public_key, abdm_hiu_private_protected FROM settings WHERE abdm_hiu_private_protected IS NOT NULL')).toEqual([]);
        expect(Buffer.from(await desk.copy()).includes(THEIR_WORDS)).toBe(false);
        // Sealed on disk.
        expect(await inFiles(root)).toEqual([]);

        await revoke();
        await vi.waitFor(async () => expect(await external()).toEqual([]), { timeout: 8000, interval: 200 });
        const outside = path.join(root, 'connector', 'outside');
        expect(await fs.readdir(outside)).toEqual(['index']);
        const after = await replayed(desk.devices.current);
        expect(after.saves).toBeGreaterThan(10);
        expect(after.holding).toBe(0);
        expect(Buffer.from(await desk.copy()).includes(THEIR_WORDS)).toBe(false);
    });

    it('forgets them once the consent\'s time to keep them has passed, with nobody saying so', async () => {
        const eraseAt = Date.now() + 15_000;
        const { desk, ask, fetchRecords, external } = await granted(new Date(eraseAt).toISOString());
        const hospital = await fetchRecords();
        await hospital.answer('txn-a');
        hospital.push('txn-a');
        await ask('cloudSyncNow');
        await vi.waitFor(async () => expect(await external()).toHaveLength(1), { timeout: 8000, interval: 200 });
        expect(Date.now()).toBeLessThan(eraseAt);

        await new Promise((done) => setTimeout(done, eraseAt - Date.now() + 100));
        expect(await external()).toEqual([]);
        expect(await fs.readdir(path.join(root, 'connector', 'outside'))).toEqual(['index']);
        expect((await replayed(desk.devices.current)).holding).toBe(0);
    });

    it('asks each time with a new key pair, and lets staff clear what it holds', async () => {
        const { ask, fetchRecords, external } = await granted();
        const first = await fetchRecords();
        const second = await fetchRecords();
        expect(second.request.body.hiRequest.keyMaterial.dhPublicKey.keyValue)
            .not.toBe(first.request.body.hiRequest.keyMaterial.dhPublicKey.keyValue);
        await second.answer('txn-b');
        second.push('txn-b');
        await ask('cloudSyncNow');
        await vi.waitFor(async () => expect(await external()).toHaveLength(1), { timeout: 8000, interval: 200 });
        await ask('abdmHiuClearExternalRecords', { patientId: 901 });
        expect(await external()).toEqual([]);
    });
});
