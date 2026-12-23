import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const JWT_SECRET = vi.hoisted(() => {
    const secret = process.env['JWT_SECRET'] || 'ipc-queue-http-test-secret';
    process.env['JWT_SECRET'] = secret;
    return secret;
});

import * as jwt from 'jsonwebtoken';
import * as os from 'node:os';
import * as path from 'node:path';
import { ApiServer, readableError } from './app';
import { FideliusService } from '../main/services/FideliusService';
import { AbdmRelayService } from '../main/services/AbdmRelayService';
import { AbdmAbhaService } from '../main/services/AbdmAbhaService';
import { HiuService } from '../main/services/HiuService';

// The server checks the role a user holds at the request's facility; these
// stub databases answer with the role the test signed into the token.
const signedRoles = new Map<number, string>();
const facilityRole = (userId: number) => signedRoles.get(Number(userId)) ?? null;

function authHeader(user: { id: number; role: string; username?: string }) {
    signedRoles.set(user.id, user.role);
    const token = jwt.sign(
        { id: user.id, role: user.role, username: user.username || 'admin' },
        JWT_SECRET,
        { expiresIn: '1h' }
    );
    return `Bearer ${token}`;
}

describe('HTTP /api/ipc queue wrapper', () => {
    let server: ApiServer;
    let db: any;

    beforeEach(() => {
        db = {
            getFacilityRole: facilityRole,
            beginWork: vi.fn(),
            endWork: vi.fn(),
            getPermissions: vi.fn().mockReturnValue(['addToQueue', 'updateQueueStatus', 'removeFromQueue', 'beginConsultation']),
            getAllRoles: vi.fn().mockReturnValue([
                { name: 'doctor', permissions: ['addToQueue', 'updateQueueStatus', 'removeFromQueue', 'beginConsultation'] },
                { name: 'receptionist', permissions: ['addToQueue', 'updateQueueStatus', 'removeFromQueue', 'beginConsultation'] }
            ]),
            getAllOverrides: vi.fn().mockReturnValue([]),
            addToQueue: vi.fn().mockReturnValue({ lastInsertRowid: 11 }),
            updateQueueStatus: vi.fn().mockReturnValue({ changes: 1 }),
            updateQueueStatusByPatientId: vi.fn().mockReturnValue({ changes: 1 }),
            removeFromQueue: vi.fn().mockReturnValue({ changes: 1 }),
            getQueue: vi.fn().mockReturnValue([]),
            beginConsultation: vi.fn().mockReturnValue({ id: 70 })
        };
        server = new ApiServer(db, os.tmpdir());
    });

    afterEach(async () => {
        await server.close();
    });

    async function postIpc(method: string, args: unknown[], user = { id: 7, role: 'admin' }) {
        return server.inject({
            method: 'POST',
            url: `/api/ipc/${method}`,
            headers: {
                authorization: authHeader(user),
                'content-type': 'application/json'
            },
            payload: args
        });
    }

    it('unpacks addToQueue [{ patientId, priority }] like Electron IPC and appends user.id', async () => {
        const response = await postIpc('addToQueue', [{ patientId: 42, priority: 2 }]);

        expect(response.statusCode).toBe(200);
        expect(db.addToQueue).toHaveBeenCalledWith(42, 2, 7);
        expect(db.addToQueue).not.toHaveBeenCalledWith({ patientId: 42, priority: 2 });
    });

    it('unpacks updateQueueStatus [{ id, status }] like Electron IPC and appends user.id', async () => {
        const response = await postIpc('updateQueueStatus', [{ id: 9, status: 'waiting' }]);

        expect(response.statusCode).toBe(200);
        expect(db.updateQueueStatus).toHaveBeenCalledWith(9, 'waiting', 7);
    });

    it('unpacks updateQueueStatusByPatientId like Electron IPC', async () => {
        const response = await postIpc('updateQueueStatusByPatientId', [{ patientId: 42, status: 'waiting' }]);

        expect(response.statusCode).toBe(200);
        expect(db.updateQueueStatusByPatientId).toHaveBeenCalledWith(42, 'waiting', 7);
    });

    it('appends authenticated user.id to removeFromQueue(id)', async () => {
        const response = await postIpc('removeFromQueue', [9]);

        expect(response.statusCode).toBe(200);
        expect(db.removeFromQueue).toHaveBeenCalledWith(9, 7, '');
    });

    it('accepts the same renderer payload on Electron IPC and HTTP for a doctor', async () => {
        const response = await postIpc('addToQueue', [{ patientId: 1, priority: 1 }], {
            id: 15,
            role: 'doctor',
            username: 'doc'
        });

        expect(response.statusCode).toBe(200);
        expect(db.addToQueue).toHaveBeenCalledWith(1, 1, 15);
    });

    it('reuses setup across HTTP IPC calls and unpacks beginConsultation like Electron', async () => {
        const first = await postIpc('addToQueue', [{ patientId: 1, priority: 1 }]);
        const second = await postIpc('beginConsultation', [{ patientId: 1, queueEntryId: 9, startRequestId: 'req-1' }]);

        expect(first.statusCode).toBe(200);
        expect(second.statusCode).toBe(200);
        expect(db.beginConsultation).toHaveBeenCalledWith(
            { patientId: 1, queueEntryId: 9, startRequestId: 'req-1' },
            7
        );
    });
});

describe('HTTP /api/ipc catalog methods', () => {
    let server: ApiServer;
    let db: any;

    beforeEach(() => {
        db = {
            getFacilityRole: facilityRole,
            beginWork: vi.fn(),
            endWork: vi.fn(),
            getPermissions: vi.fn().mockReturnValue(['searchConditions', 'createCondition', 'createMedicine']),
            getAllRoles: vi.fn().mockReturnValue([
                { name: 'doctor', permissions: ['searchConditions', 'createCondition', 'createMedicine'] }
            ]),
            getAllOverrides: vi.fn().mockReturnValue([]),
            searchConditions: vi.fn().mockReturnValue([{ id: 1, name: 'Influenza' }]),
            createCondition: vi.fn().mockReturnValue({ id: 2, name: 'URI' }),
            createMedicine: vi.fn().mockReturnValue({ id: 3, name: 'Paracetamol' })
        };
        server = new ApiServer(db, os.tmpdir());
    });

    afterEach(async () => {
        await server.close();
    });

    it('forwards catalog search and Add new with the same args Electron IPC unpacks', async () => {
        const token = jwt.sign({ id: 15, role: 'doctor', username: 'doc' }, JWT_SECRET, { expiresIn: '1h' });
        const search = await server.inject({
            method: 'POST',
            url: '/api/ipc/searchConditions',
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            payload: ['flu']
        });
        const create = await server.inject({
            method: 'POST',
            url: '/api/ipc/createCondition',
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            payload: [{ name: 'URI' }]
        });
        expect(search.statusCode).toBe(200);
        expect(create.statusCode).toBe(200);
        expect(db.searchConditions).toHaveBeenCalledWith('flu');
        expect(db.createCondition).toHaveBeenCalledWith({ name: 'URI' });
    });
});

describe('hash SPA fallback', () => {
    let server: ApiServer;

    beforeEach(() => {
        server = new ApiServer({} as any, os.tmpdir());
    });

    afterEach(async () => {
        await server.close();
    });

    it('rewrites /settings to /#/settings before the empty-hash login map', async () => {
        const response = await server.inject({ method: 'GET', url: '/settings' });
        expect(response.statusCode).toBe(302);
        expect(response.headers.location).toBe('/#/settings');
    });

    it('rewrites other app paths the same way', async () => {
        const queue = await server.inject({ method: 'GET', url: '/queue' });
        const visits = await server.inject({ method: 'GET', url: '/visits' });
        expect(queue.headers.location).toBe('/#/queue');
        expect(visits.headers.location).toBe('/#/visits');
    });

    it('does not rewrite API routes', async () => {
        const response = await server.inject({ method: 'GET', url: '/api/missing' });
        expect(response.statusCode).toBe(404);
        expect(response.headers.location).toBeUndefined();
    });

    it('preserves query string on rewrite', async () => {
        const response = await server.inject({ method: 'GET', url: '/patients?editId=5' });
        expect(response.statusCode).toBe(302);
        expect(response.headers.location).toBe('/#/patients?editId=5');
    });
});

describe('installing on a phone', () => {
    let server: ApiServer;

    beforeEach(() => {
        server = new ApiServer({} as any, path.resolve(__dirname, '../renderer'));
    });

    afterEach(async () => {
        await server.close();
    });

    it('serves the manifest from the root with its content type', async () => {
        const response = await server.inject({ method: 'GET', url: '/manifest.webmanifest' });
        expect(response.statusCode).toBe(200);
        expect(response.headers['content-type']).toContain('application/manifest+json');
        expect(response.json().name).toBe('NalamDesk');
    });

    it('tells the browser to keep no API response', async () => {
        for (const url of ['/api/server/hello', '/api/missing']) {
            const response = await server.inject({ method: 'GET', url });
            expect(response.headers['cache-control'], url).toBe('no-store');
        }
        const refused = await server.inject({ method: 'POST', url: '/api/ipc/getPatients', payload: {} });
        expect(refused.statusCode).toBeGreaterThanOrEqual(400);
        expect(refused.headers['cache-control']).toBe('no-store');
    });
});

describe('HTTP /api/ipc ABDM flows for LAN clients', () => {
    let server: ApiServer;
    let db: any;
    let savedSettings: any[];
    let rolePerms: Record<string, string[]>;

    beforeEach(() => {
        savedSettings = [];
        rolePerms = {
            receptionist: ['abdmAbhaLookup', 'abdmLinkAbha', 'abdmGetConfig', 'abdmAbhaRequestOtp'],
            doctor: ['abdmAbhaLookup', 'abdmLinkAbha', 'abdmGetConfig', 'abdmTransferBundle']
        };
        db = {
            getFacilityRole: facilityRole,
            beginWork: vi.fn(),
            endWork: vi.fn(),
            getPermissions: vi.fn().mockImplementation((role: string) => rolePerms[role] || []),
            getAllRoles: vi.fn().mockImplementation(() => Object.entries(rolePerms).map(([name, permissions]) => ({ name, permissions }))),
            getAllOverrides: vi.fn().mockReturnValue([]),
            getSettings: vi.fn().mockReturnValue({}),
            saveSettings: vi.fn().mockImplementation((patch: any) => {
                savedSettings.push(patch);
                return { changes: 1 };
            }),
            linkAbhaAddress: vi.fn().mockReturnValue({ id: 7 }),
            expireFetchedRecords: vi.fn(),
            getFetchedRecords: vi.fn().mockReturnValue([{
                id: 11, consent_id: 2, fetched_at: '2026-09-26 10:00:00',
                expires_at: '2099-01-01 00:00:00', status: 'cached',
                bundle_json: JSON.stringify({
                    resourceType: 'Bundle', type: 'document', entry: [{
                        resource: {
                            resourceType: 'Condition',
                            code: { text: 'Asthma' }, clinicalStatus: 'active'
                        }
                    }]
                })
            }]),
            clearFetchedRecords: vi.fn().mockReturnValue({ changes: 1 }),
            logAudit: vi.fn()
        };
        server = new ApiServer(db, os.tmpdir());
    });

    afterEach(async () => {
        await server.close();
    });

    function postIpc(method: string, args: unknown[], role = 'admin') {
        return server.inject({
            method: 'POST',
            url: `/api/ipc/${method}`,
            headers: {
                authorization: authHeader({ id: 7, role }),
                'content-type': 'application/json'
            },
            payload: args
        });
    }

    it('serves ABDM config and lookup over LAN in mock mode', async () => {
        const config = await postIpc('abdmGetConfig', []);
        expect(config.statusCode).toBe(200);
        expect(config.json()).toMatchObject({ mock: true });

        const lookup = await postIpc('abdmAbhaLookup', [{ abhaAddress: 'demo@sbx' }]);
        expect(lookup.statusCode).toBe(200);
        expect(lookup.json().mock).toBe(true);
    });

    it('refuses ABHA enrolment over LAN without consent, and records the consent against the patient', async () => {
        const refused = await postIpc('abdmAbhaRequestOtp', [{ via: 'aadhaar', identifier: '123412341234', mobile: '9876543210', patientId: 9 }], 'receptionist');
        expect(refused.statusCode).not.toBe(200);
        expect(db.logAudit).not.toHaveBeenCalled();

        const consent = { termsAgreed: true, declarations: [true, false, true, true, true], workerConfirmed: true, beneficiaryConfirmed: true, beneficiaryName: 'Asha' };
        const sent = await postIpc('abdmAbhaRequestOtp', [{ via: 'aadhaar', identifier: '123412341234', mobile: '9876543210', patientId: 9, consent }], 'receptionist');
        expect(sent.statusCode).toBe(200);
        expect(sent.json().mock).toBe(true);
        expect(db.logAudit).toHaveBeenCalledWith('ABHA_CONSENT', 'patients', 9, 7, expect.stringContaining('terms agreed, declarations YNYYY, beneficiary Asha confirmed'));
        expect(JSON.stringify(db.logAudit.mock.calls)).not.toContain('123412341234');
    });

    it('saves ABDM config over LAN for admins, with no ABDM credentials to save', async () => {
        const response = await postIpc('abdmSaveConfig', [{
            gateway_env: 'staging', client_id: 'CID', mock: false, hip_id: ' H1 '
        }]);
        expect(response.statusCode).toBe(200);
        expect(savedSettings[0]).toEqual({ abdm_hip_id: 'H1', abdm_mock: 0 });
        const removed = await postIpc('abdmSetSecret', [{ secret: 'x' }]);
        expect(removed.statusCode).not.toBe(200);
    });

    it('shares the desktop relay connection with LAN browsers', async () => {
        const send = vi.fn(async () => ({ status: 200, body: { abhaAddress: 'real@abdm', fullName: 'Real Patient' } }));
        const relay = new AbdmRelayService({ getSettings: () => ({}), relay: () => send, pairedHfrId: () => 'IN2710000123' });
        const paired = new ApiServer(db, os.tmpdir(), undefined, {
            relay, abha: new AbdmAbhaService({ relay }), hiu: new HiuService({ relay })
        });
        try {
            const config = await paired.inject({
                method: 'POST', url: '/api/ipc/abdmGetConfig',
                headers: { authorization: authHeader({ id: 1, role: 'receptionist' }), 'content-type': 'application/json' },
                payload: []
            });
            expect(config.json()).toMatchObject({ mock: false, paired: true, paired_hfr_id: 'IN2710000123' });
            const lookup = await paired.inject({
                method: 'POST', url: '/api/ipc/abdmAbhaLookup',
                headers: { authorization: authHeader({ id: 1, role: 'receptionist' }), 'content-type': 'application/json' },
                payload: [{ abhaAddress: 'real@abdm' }]
            });
            expect(lookup.json()).toEqual({ exists: true, name: 'Real Patient', mock: false });
            expect(send).toHaveBeenCalledWith('POST', '/abdm/abha/v3/phr/web/login/abha/search', { abhaAddress: 'real@abdm' });
        } finally {
            await paired.close();
        }
    });

    it('forbids ABDM config writes for non-admin LAN roles', async () => {
        const response = await postIpc('abdmSaveConfig', [{ hip_id: 'H1' }], 'doctor');
        expect(response.statusCode).toBe(403);
    });

    it('links health IDs over LAN for desk roles', async () => {
        const response = await postIpc('abdmLinkAbha', [
            { patientId: 7, abhaAddress: 'asha@sbx', abhaName: 'Asha' }
        ], 'receptionist');
        expect(response.statusCode).toBe(200);
        expect(db.linkAbhaAddress).toHaveBeenCalledWith(
            7,
            expect.objectContaining({ abhaAddress: 'asha@sbx' }),
            expect.anything()
        );
    });

    it('serves parsed external records over LAN to desk readers', async () => {
        rolePerms.receptionist = ['abdmHiuGetExternalRecords'];
        const response = await postIpc('abdmHiuGetExternalRecords', [{ patientId: 1 }], 'receptionist');
        expect(response.statusCode).toBe(200);
        expect(db.expireFetchedRecords).toHaveBeenCalled();
        const rows = response.json();
        expect(rows).toHaveLength(1);
        expect(rows[0].parsed.diagnoses).toEqual([{ text: 'Asthma', code: undefined, status: 'active' }]);
    });

    it('restricts cache clearing to clinical roles over LAN', async () => {
        rolePerms.receptionist = ['abdmHiuGetExternalRecords'];
        rolePerms.doctor = [...rolePerms.doctor, 'abdmHiuClearExternalRecords'];
        const denied = await postIpc('abdmHiuClearExternalRecords', [{ patientId: 1 }], 'receptionist');
        expect(denied.statusCode).toBe(403);
        expect(db.clearFetchedRecords).not.toHaveBeenCalled();

        const allowed = await postIpc('abdmHiuClearExternalRecords', [{ patientId: 1 }], 'doctor');
        expect(allowed.statusCode).toBe(200);
        expect(db.clearFetchedRecords).toHaveBeenCalledWith(1, expect.anything());
    });

    it('links visits over LAN for clinicians only, and refuses in mock mode', async () => {
        rolePerms.receptionist = ['abdmHiuGetExternalRecords'];
        rolePerms.doctor = [...rolePerms.doctor, 'abdmHipLinkVisit'];
        const denied = await postIpc('abdmHipLinkVisit', [{ visitId: 3 }], 'receptionist');
        expect(denied.statusCode).toBe(403);

        // Mock mode refuses, with the message the desktop app would show.
        const mock = await postIpc('abdmHipLinkVisit', [{ visitId: 3 }], 'doctor');
        expect(mock.statusCode).toBe(500);
        expect(mock.json().error).not.toBe('Internal server error');

        const linkVisit = vi.fn().mockResolvedValue({ status: 'linking' });
        const relay = new AbdmRelayService({ getSettings: () => ({}) });
        const paired = new ApiServer(db, os.tmpdir(), undefined, {
            relay, abha: new AbdmAbhaService({ relay }), hiu: new HiuService({ relay }), hip: { linkVisit } as any
        });
        const unlinked = new ApiServer(db, os.tmpdir(), undefined, { relay, abha: new AbdmAbhaService({ relay }), hiu: new HiuService({ relay }) });
        try {
            const ok = await paired.inject({
                method: 'POST', url: '/api/ipc/abdmHipLinkVisit',
                headers: { authorization: authHeader({ id: 7, role: 'doctor' }), 'content-type': 'application/json' },
                payload: [{ visitId: '3' }]
            });
            expect(ok.json()).toEqual({ status: 'linking' });
            expect(linkVisit).toHaveBeenCalledWith(3);
            const none = await unlinked.inject({
                method: 'POST', url: '/api/ipc/abdmHipLinkVisit',
                headers: { authorization: authHeader({ id: 7, role: 'doctor' }), 'content-type': 'application/json' },
                payload: [{ visitId: 3 }]
            });
            expect(none.statusCode).toBe(500);
        } finally {
            await paired.close();
            await unlinked.close();
        }
    });

    it('imports outside medications over LAN through the safety gate', async () => {
        rolePerms.receptionist = ['abdmHiuGetExternalRecords'];
        rolePerms.doctor = [...rolePerms.doctor, 'abdmHiuImportMedication'];
        const denied = await postIpc('abdmHiuImportMedication', [{ patientId: 1, medicine_name: 'Amlodipine' }], 'receptionist');
        expect(denied.statusCode).toBe(403);

        db.importExternalMedication = vi.fn().mockReturnValue({ id: 31, medicine_name: 'Amlodipine' });
        const allowed = await postIpc('abdmHiuImportMedication', [{
            patientId: 1, medicine_name: 'Amlodipine', dosage: '5mg', frequency: '1-0-0', source: 'Outside record #4'
        }], 'doctor');
        expect(allowed.statusCode).toBe(200);
        expect(db.importExternalMedication).toHaveBeenCalledWith(1, expect.objectContaining({
            medicine_name: 'Amlodipine', source: 'Outside record #4'
        }), null, expect.anything());
    });

    it('transfers bundles over LAN without exposing the recipient key', async () => {
        const { keyMaterial } = new FideliusService().generateKeyMaterial();
        db.getSettings = vi.fn().mockReturnValue({
            abdm_recipient_key: JSON.stringify(keyMaterial),
            abdm_hip_endpoint: ''
        });
        const response = await postIpc('abdmTransferBundle', [
            { bundle: { resourceType: 'Bundle', entry: [] } }
        ], 'doctor');
        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({ status: 'mock-loopback' });
    });

    it('rejects LAN transfers for nurses', async () => {
        const response = await postIpc('abdmTransferBundle', [
            { bundle: { resourceType: 'Bundle', entry: [] } }
        ], 'nurse');
        expect(response.statusCode).toBe(403);
    });
});

describe('HTTP /api/ipc override admin over LAN', () => {
    let server: ApiServer;
    let db: any;

    beforeEach(() => {
        db = {
            getFacilityRole: facilityRole,
            beginWork: vi.fn(),
            endWork: vi.fn(),
            getAllRoles: vi.fn().mockReturnValue([]),
            getAllOverrides: vi.fn().mockReturnValue([]),
            getUserOverrides: vi.fn().mockReturnValue([]),
            saveUserOverride: vi.fn().mockReturnValue({ id: 3 }),
            deleteUserOverride: vi.fn().mockReturnValue({ changes: 1 })
        };
        server = new ApiServer(db, os.tmpdir());
    });

    afterEach(async () => {
        await server.close();
    });

    async function postIpc(method: string, args: unknown[]) {
        return server.inject({
            method: 'POST',
            url: `/api/ipc/${method}`,
            headers: {
                authorization: authHeader({ id: 1, role: 'admin' }),
                'content-type': 'application/json'
            },
            payload: args
        });
    }

    it('routes saveUserOverride through the DB alias instead of 404', async () => {
        const input = { userId: 20, action: 'updateQueueStatus', effect: 'allow', reason: 'Covers Tuesdays' };
        const response = await postIpc('saveUserOverride', [input]);
        expect(response.statusCode).toBe(200);
        expect(db.saveUserOverride).toHaveBeenCalledWith(input, 1);
    });

    it('unpacks deleteUserOverride to positional args instead of silent no-op', async () => {
        const response = await postIpc('deleteUserOverride', [{ userId: 20, action: 'updateQueueStatus' }]);
        expect(response.statusCode).toBe(200);
        expect(db.deleteUserOverride).toHaveBeenCalledWith(20, 'updateQueueStatus', 1);
    });
});

describe('HTTP /api/ipc billing ledger over LAN', () => {
    let server: ApiServer;
    let db: any;

    beforeEach(() => {
        db = {
            getFacilityRole: facilityRole,
            beginWork: vi.fn(),
            endWork: vi.fn(),
            getAllRoles: vi.fn().mockReturnValue([
                { name: 'doctor', permissions: ['createInvoice', 'recordPayment'] },
                { name: 'receptionist', permissions: ['createInvoice', 'recordPayment', 'refundPayment', 'voidInvoice'] }
            ]),
            getAllOverrides: vi.fn().mockReturnValue([]),
            getInvoice: vi.fn().mockReturnValue({ id: 1 }),
            createInvoice: vi.fn().mockReturnValue({ id: 2 }),
            recordPayment: vi.fn().mockReturnValue({ id: 3 }),
            refundPayment: vi.fn().mockReturnValue({ id: 4 }),
            voidInvoice: vi.fn().mockReturnValue({ id: 2 })
        };
        server = new ApiServer(db, os.tmpdir());
    });

    afterEach(async () => {
        await server.close();
    });

    async function postIpc(method: string, args: unknown[], role = 'receptionist') {
        return server.inject({
            method: 'POST',
            url: `/api/ipc/${method}`,
            headers: {
                authorization: authHeader({ id: 7, role }),
                'content-type': 'application/json'
            },
            payload: args
        });
    }

    it('unpacks billing calls through shared arg routes', async () => {
        const created = await postIpc('createInvoice', [{ visitId: 9, items: [] }]);
        expect(created.statusCode).toBe(200);
        expect(db.createInvoice).toHaveBeenCalledWith({ visitId: 9, items: [] }, 7);

        const paid = await postIpc('recordPayment', [{ invoiceId: 2, amount: 100, method: 'upi' }]);
        expect(paid.statusCode).toBe(200);

        const denied = await postIpc('refundPayment', [{ paymentId: 3, reason: 'x' }], 'doctor');
        expect(denied.statusCode).toBe(403);
        expect(db.refundPayment).not.toHaveBeenCalled();
    });

    it('shows refusals written for people, and hides internal errors', async () => {
        db.recordPayment.mockImplementationOnce(() => { throw new Error('Payment exceeds the amount due (300).'); });
        const refused = await postIpc('recordPayment', [{ invoiceId: 2, amount: 900 }]);
        expect(refused.statusCode).toBe(500);
        expect(refused.json()).toEqual({ error: 'Payment exceeds the amount due (300).' });

        db.recordPayment.mockImplementationOnce(() => { throw new TypeError("Cannot read properties of undefined (reading 'id')"); });
        expect((await postIpc('recordPayment', [{ invoiceId: 2, amount: 1 }])).json()).toEqual({ error: 'Internal server error' });

        db.recordPayment.mockImplementationOnce(() => {
            throw Object.assign(new Error('UNIQUE constraint failed: payments.client_key'), { code: 'SQLITE_CONSTRAINT_UNIQUE' });
        });
        expect((await postIpc('recordPayment', [{ invoiceId: 2, amount: 1 }])).json()).toEqual({ error: 'Internal server error' });
    });
});

describe('readableError', () => {
    it('passes plain messages and withholds driver, system and programming errors', () => {
        expect(readableError(new Error('Transfer endpoint must be an https URL.'))).toBe('Transfer endpoint must be an https URL.');
        expect(readableError(new TypeError('x is not a function'))).toBeNull();
        expect(readableError(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }))).toBeNull();
        expect(readableError(new Error('no such column: foo'))).toBeNull();
        expect(readableError(new Error('x'.repeat(501)))).toBeNull();
        expect(readableError('a string')).toBeNull();
        class SqliteError extends Error { }
        expect(readableError(new SqliteError('database is locked'))).toBeNull();
    });
});

describe('HTTP /api/ipc service methods (#196)', () => {
    let server: ApiServer;
    let db: any;
    let after: ReturnType<typeof vi.fn>;
    const run = vi.fn();

    beforeEach(() => {
        db = {
            beginWork: vi.fn(),
            endWork: vi.fn(),
            runWork: vi.fn(async (work: () => unknown) => work()),
            auditDenial: vi.fn(),
            // Roles come from the facility grant, as stored; the token's role is not trusted.
            getFacilityRole: vi.fn((userId: number) => ({ 1: 'admin', 5: 'nurse', 6: 'receptionist' } as Record<number, string>)[userId] ?? 'doctor'),
            getAllRoles: vi.fn().mockReturnValue([]),
            getAllOverrides: vi.fn().mockReturnValue([]),
            saveSettings: vi.fn().mockReturnValue({ changes: 1 })
        };
        run.mockReset();
        after = vi.fn();
        server = new ApiServer(db, os.tmpdir());
        server.registerServiceMethods({
            cloudGetStatus: { access: 'user', run: () => ({ state: 'paired' }) },
            cloudRequestPairing: { access: 'admin', run },
            cloudDecide: { access: 'desk', run: () => ({ success: true }) },
            cloudSyncNow: { access: 'user', selfFenced: true, run: () => ({ saved: 1 }) }
        }, after);
    });

    afterEach(async () => {
        await server.close();
    });

    function post(method: string, args: unknown[], user: { id: number; role: string }) {
        return server.inject({
            method: 'POST',
            url: `/api/ipc/${method}`,
            headers: { authorization: authHeader(user), 'content-type': 'application/json' },
            payload: args
        });
    }

    it('serves registered methods to the roles they allow, inside restore-drained work', async () => {
        const status = await post('cloudGetStatus', [], { id: 5, role: 'nurse' });
        expect(status.statusCode).toBe(200);
        expect(status.json()).toEqual({ state: 'paired' });
        expect(db.runWork).toHaveBeenCalledTimes(1);

        expect((await post('cloudDecide', [{}], { id: 6, role: 'receptionist' })).statusCode).toBe(200);
        expect((await post('cloudSyncNow', [], { id: 6, role: 'nurse' })).json()).toEqual({ saved: 1 });
        expect(db.runWork).toHaveBeenCalledTimes(2);
    });

    it('announces cloud changes on the events stream, not reads or refusals', async () => {
        const publish = vi.spyOn(server.events, 'publish');
        await post('cloudGetStatus', [], { id: 5, role: 'nurse' });
        await post('cloudRequestPairing', [{}], { id: 5, role: 'doctor' });
        expect(publish).not.toHaveBeenCalled();
        await post('cloudRequestPairing', [{}], { id: 1, role: 'admin' });
        expect(publish).toHaveBeenCalledWith('cloud', 'cloudRequestPairing');
        await post('cloudDecide', [{}], { id: 6, role: 'receptionist' });
        expect(publish).toHaveBeenCalledWith('bookings', 'cloudDecide');
    });

    it('refuses and audits other roles', async () => {
        const denied = await post('cloudRequestPairing', [{}], { id: 5, role: 'doctor' });
        expect(denied.statusCode).toBe(403);
        expect(run).not.toHaveBeenCalled();
        expect(db.auditDenial).toHaveBeenCalledWith(expect.objectContaining({ method: 'cloudRequestPairing', channel: 'lan' }));
        expect((await post('cloudDecide', [{}], { id: 5, role: 'nurse' })).statusCode).toBe(403);
    });

    it('passes the method error message to the admin screen', async () => {
        run.mockRejectedValueOnce(new Error('This pairing code has expired.'));
        const failed = await post('cloudRequestPairing', [{}], { id: 1, role: 'admin' });
        expect(failed.statusCode).toBe(500);
        expect(failed.json()).toEqual({ error: 'This pairing code has expired.' });

        db.runWork.mockRejectedValueOnce(new Error('RESTORE_IN_PROGRESS'));
        expect((await post('cloudRequestPairing', [{}], { id: 1, role: 'admin' })).statusCode).toBe(503);
    });

    it('tells the host after a database method succeeds', async () => {
        const saved = await post('saveSettings', [{ backup_schedule: '02:00' }], { id: 1, role: 'admin' });
        expect(saved.statusCode).toBe(200);
        expect(after).toHaveBeenCalledWith('saveSettings', [{ backup_schedule: '02:00' }]);
        after.mockImplementationOnce(() => { throw new Error('boom'); });
        expect((await post('saveSettings', [{}], { id: 1, role: 'admin' })).statusCode).toBe(200);
    });

    it('will not shadow a database method', () => {
        expect(() => server.registerServiceMethods({ getQueue: { access: 'user', run: () => [] } })).toThrow('already a database method');
    });
});
