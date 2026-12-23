import * as crypto from 'node:crypto';
import { describe, it, expect, vi } from 'vitest';
import { AbdmAbhaService, formatAbhaNumber, toPublicKeyPem } from './AbdmAbhaService';
import { ABHA_DECLARATIONS } from '../../shared/abha-consent';

const CONSENT = {
    termsAgreed: true,
    declarations: ABHA_DECLARATIONS.map((d) => d.required),
    workerConfirmed: true,
    beneficiaryConfirmed: true,
    beneficiaryName: 'Real Patient'
};

function mockRelay() {
    return { isMockMode: () => true, send: vi.fn() };
}

const { publicKey: ABHA_PUBLIC_KEY, privateKey: ABHA_PRIVATE_KEY } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
});

const decrypt = (value: string) => crypto.privateDecrypt(
    { key: ABHA_PRIVATE_KEY, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' },
    Buffer.from(value, 'base64')
).toString('utf8');

// The sandbox sends the key as bare base64 SPKI, without PEM armour.
const BARE_KEY = ABHA_PUBLIC_KEY.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');

/** A paired relay: the certificate route answers with the ABHA key, others from `answers` by path. */
function liveRelay(answers: Record<string, unknown> = {}, cert: unknown = { publicKey: BARE_KEY, encryptionAlgorithm: 'RSA/ECB/OAEPWithSHA-1AndMGF1Padding' }) {
    const send = vi.fn(async (_upstream: string, _method: string, path: string, _body?: unknown, _headers?: Record<string, string>) =>
        (path === '/v3/profile/public/certificate' ? cert : answers[path] ?? {}));
    return { isMockMode: vi.fn(() => false), send };
}

describe('AbdmAbhaService (mock gateway)', () => {
    it('refuses enrolment until every consent box is in, before calling anything', async () => {
        const relay = mockRelay();
        const svc = new AbdmAbhaService({ relay });
        await expect(svc.requestEnrollmentOtp({ via: 'aadhaar', identifier: '123412341234' })).rejects.toThrow('must agree');
        for (const partial of [
            { ...CONSENT, termsAgreed: false },
            { ...CONSENT, workerConfirmed: false },
            { ...CONSENT, beneficiaryConfirmed: false },
            { ...CONSENT, declarations: CONSENT.declarations.map(() => true) },
            { ...CONSENT, declarations: CONSENT.declarations.slice(1) }
        ]) {
            await expect(svc.requestEnrollmentOtp({ via: 'aadhaar', identifier: '123412341234', consent: partial })).rejects.toThrow('must agree');
        }
        expect(relay.send).not.toHaveBeenCalled();
    });

    it('validates identifiers before requesting enrollment codes', async () => {
        const svc = new AbdmAbhaService({ relay: mockRelay() });
        await expect(svc.requestEnrollmentOtp({ via: 'aadhaar', identifier: '123', consent: CONSENT }))
            .rejects.toThrow('12 digits');
        await expect(svc.requestEnrollmentOtp({ via: 'mobile', identifier: '9876543210' }))
            .rejects.toThrow('starts with an Aadhaar number');
    });

    it('runs the mock enrollment round trip with any 6-digit code, and never calls the relay', async () => {
        const relay = mockRelay();
        const svc = new AbdmAbhaService({ relay });
        const started = await svc.requestEnrollmentOtp({ via: 'aadhaar', identifier: '123412341234', mobile: '9876543210', consent: CONSENT });
        expect(started.txnId.startsWith('mock-txn-')).toBe(true);
        expect(started.mock).toBe(true);
        expect(started.hint).toContain('6-digit');

        const created = await svc.confirmEnrollmentOtp(started.txnId, '482916');
        expect(created.abhaAddress.endsWith('@sbx')).toBe(true);
        expect(created.name).toBe('Demo Patient');
        expect(created.mock).toBe(true);
        expect(relay.send).not.toHaveBeenCalled();
    });

    it('serves the mock when no relay is wired at all', async () => {
        const svc = new AbdmAbhaService();
        expect(await svc.lookupAddress('demo.patient@sbx')).toMatchObject({ exists: true, mock: true });
    });

    it('rejects short codes before calling the gateway', async () => {
        const svc = new AbdmAbhaService({ relay: mockRelay() });
        await expect(svc.confirmEnrollmentOtp('mock-txn-1', '12')).rejects.toThrow('6-digit');
        await expect(svc.confirmEnrollmentOtp('', '482916')).rejects.toThrow('transaction is missing');
    });

    it('looks up addresses and reports missing ones', async () => {
        const svc = new AbdmAbhaService({ relay: mockRelay() });
        const found = await svc.lookupAddress('demo.patient@sbx');
        expect(found).toMatchObject({ exists: true, mock: true });
        const missing = await svc.lookupAddress('unknown.person@sbx');
        expect(missing.exists).toBe(false);
        await expect(svc.lookupAddress(' ')).rejects.toThrow('Health ID is required');
    });

    it('does not send an ABHA number to the address search', async () => {
        const relay = mockRelay();
        const svc = new AbdmAbhaService({ relay });
        const before = (relay.send as any).mock?.calls?.length ?? 0;
        await expect(svc.lookupAddress('91-1234-5678-9012')).rejects.toThrow('login code');
        await expect(svc.lookupAddress('91123456789012')).rejects.toThrow('login code');
        expect((relay.send as any).mock?.calls?.length ?? 0).toBe(before);
    });

    it('fetches a printable card payload', async () => {
        const svc = new AbdmAbhaService({ relay: mockRelay() });
        const card = await svc.getCard('demo.patient@sbx');
        expect(card).toMatchObject({ abhaAddress: 'demo.patient@sbx', mock: true });
        expect(card.name).toBeTruthy();
        await expect(svc.getCard('')).rejects.toThrow('Health ID is required');
    });

    it('runs the mock profile-login round trip with any 6-digit code', async () => {
        const svc = new AbdmAbhaService({ relay: mockRelay() });
        await expect(svc.requestLoginOtp('')).rejects.toThrow('Health ID is required');
        const started = await svc.requestLoginOtp('asha.worker@sbx');
        expect(started.txnId.startsWith('mock-login-')).toBe(true);
        expect(started.mock).toBe(true);
        expect(started.hint).toContain('6-digit');

        // The verified address is the requested one, not a fixed demo address.
        const verified = await svc.verifyLoginOtp(started.txnId, '482916');
        expect(verified).toMatchObject({ abhaAddress: 'asha.worker@sbx', mock: true });
        await expect(svc.verifyLoginOtp('', '482916')).rejects.toThrow('transaction is missing');
        await expect(svc.verifyLoginOtp(started.txnId, '12')).rejects.toThrow('6-digit');
    });

    it('falls back to the profile payload for unknown mock transactions', async () => {
        const svc = new AbdmAbhaService({ relay: mockRelay() });
        const verified = await svc.verifyLoginOtp('mock-login-unknown', '482916');
        expect(verified.abhaAddress).toBe('demo.patient@sbx');
    });
});

describe('AbdmAbhaService (through the relay)', () => {
    it('sends enrollment in the v3 envelope the sandbox accepts, RSA-encrypting the Aadhaar number and OTP', async () => {
        const relay = liveRelay({
            '/v3/enrollment/request/otp': { txnId: 'live-txn-1', message: 'OTP sent' },
            '/v3/enrollment/enrol/byAadhaar': {
                txnId: 'live-txn-1', isNew: true,
                ABHAProfile: { ABHANumber: '91-1234-5678-9012', phrAddress: ['real@sbx'], firstName: 'Real', middleName: '', lastName: 'Patient' }
            }
        });
        const svc = new AbdmAbhaService({ relay });

        const started = await svc.requestEnrollmentOtp({ via: 'aadhaar', identifier: '1234 5678 9012', mobile: '+91 98765 43210', consent: CONSENT });
        expect(started).toEqual({ txnId: 'live-txn-1', mock: false });
        const [upstream, method, path, body] = relay.send.mock.calls[1]!;
        expect([upstream, method, path]).toEqual(['abha', 'POST', '/v3/enrollment/request/otp']);
        expect(body).toMatchObject({ txnId: '', scope: ['abha-enrol'], loginHint: 'aadhaar', otpSystem: 'aadhaar' });
        expect(decrypt((body as any).loginId)).toBe('123456789012');
        expect(relay.send.mock.calls[0]!.slice(0, 3)).toEqual(['abha', 'GET', '/v3/profile/public/certificate']);

        expect(await svc.confirmEnrollmentOtp('live-txn-1', '482916')).toEqual({ abhaAddress: 'real@sbx', abhaNumber: '91-1234-5678-9012', name: 'Real Patient', mock: false, txnId: 'live-txn-1', verifyMobile: true });
        const [, confirmMethod, confirmPath, confirmBody] = relay.send.mock.calls[2]! as any[];
        expect([confirmMethod, confirmPath]).toEqual(['POST', '/v3/enrollment/enrol/byAadhaar']);
        expect(confirmBody.consent).toEqual({ code: 'abha-enrollment', version: '1.4' });
        expect(confirmBody.authData.authMethods).toEqual(['otp']);
        expect(confirmBody.authData.otp).toMatchObject({ txnId: 'live-txn-1', mobile: '9876543210' });
        expect(decrypt(confirmBody.authData.otp.otpValue)).toBe('482916');
    });

    it('refuses a malformed enrolment mobile before calling ABDM', async () => {
        const relay = liveRelay();
        const svc = new AbdmAbhaService({ relay });
        await expect(svc.requestEnrollmentOtp({ via: 'aadhaar', identifier: '123412341234', mobile: '12345', consent: CONSENT })).rejects.toThrow('10 digits');
        expect(relay.send).not.toHaveBeenCalled();
    });

    it('requires the enrolment mobile before the Aadhaar OTP is spent (#265)', async () => {
        const relay = liveRelay();
        const svc = new AbdmAbhaService({ relay });
        for (const mobile of [undefined, '', '   ']) {
            await expect(svc.requestEnrollmentOtp({ via: 'aadhaar', identifier: '123412341234', mobile, consent: CONSENT } as any))
                .rejects.toThrow('ABDM needs it to create the ABHA');
        }
        expect(relay.send).not.toHaveBeenCalled();
    });

    it('always sends the mobile on enrol/byAadhaar, and refuses a transaction whose mobile was lost (#265)', async () => {
        const relay = liveRelay({
            '/v3/enrollment/request/otp': { txnId: 'live-txn-2' },
            '/v3/enrollment/enrol/byAadhaar': { authResult: 'success', ABHAProfile: { phrAddress: ['real@sbx'], firstName: 'Real' } }
        });
        const svc = new AbdmAbhaService({ relay });
        await svc.requestEnrollmentOtp({ via: 'aadhaar', identifier: '123412341234', mobile: '98765 43210', consent: CONSENT });
        await svc.confirmEnrollmentOtp('live-txn-2', '482916');
        const enrol = relay.send.mock.calls.find((c: any[]) => c[2] === '/v3/enrollment/enrol/byAadhaar')! as any[];
        expect(enrol[3].authData.otp.mobile).toBe('9876543210');

        // A transaction this process never started (e.g. after a restart) has no mobile.
        const calls = relay.send.mock.calls.length;
        await expect(svc.confirmEnrollmentOtp('unknown-txn', '482916')).rejects.toThrow('request a new code');
        expect(relay.send.mock.calls.length).toBe(calls);
    });

    it('verifies mobile updates through v3 auth/byAbdm with mobile-verify scope', async () => {
        const relay = liveRelay({ '/v3/enrollment/auth/byAbdm': { authResult: 'success', ABHAProfile: { phrAddress: ['real@sbx'], name: 'Real Patient' } } });
        const svc = new AbdmAbhaService({ relay });
        expect(await svc.confirmEnrollmentOtp({ via: 'byAbdm', txnId: 'live-txn-2', otp: '482916' }))
            .toEqual({ abhaAddress: 'real@sbx', name: 'Real Patient', mock: false });
        const [, method, path, body] = relay.send.mock.calls[1]! as any[];
        expect([method, path]).toEqual(['POST', '/v3/enrollment/auth/byAbdm']);
        expect(body.scope).toEqual(['abha-enrol', 'mobile-verify']);
    });

    it('suggests addresses with the Transaction_Id header and registers one as preferred', async () => {
        const relay = liveRelay({
            '/v3/enrollment/enrol/suggestion': { abhaAddressList: ['real.1990'] },
            '/v3/enrollment/enrol/abha-address': { txnId: 'txn-1' }
        });
        const svc = new AbdmAbhaService({ relay });
        await expect(svc.suggestAbhaAddresses('')).rejects.toThrow('transaction is missing');
        expect(await svc.suggestAbhaAddresses('txn-1')).toMatchObject({ suggestions: ['real.1990'], mock: false });
        expect(relay.send.mock.calls[0]).toEqual(['abha', 'GET', '/v3/enrollment/enrol/suggestion', undefined, { 'transaction_id': 'txn-1' }]);
        expect(await svc.setEnrolAbhaAddress('txn-1', 'real.1990@sbx')).toEqual({ abhaAddress: 'real.1990@sbx', mock: false });
        expect(relay.send.mock.calls[1]!.slice(1, 4)).toEqual(['POST', '/v3/enrollment/enrol/abha-address', { txnId: 'txn-1', abhaAddress: 'real.1990', preferred: 1 }]);
    });

    it('asks to verify the mobile only when ABDM did not put the given one on the ABHA', async () => {
        for (const [onProfile, verifyMobile] of [['9876543210', undefined], ['******3210', undefined], ['', true], ['9000000001', true]] as const) {
            const relay = liveRelay({
                '/v3/enrollment/request/otp': { txnId: 't' },
                '/v3/enrollment/enrol/byAadhaar': { txnId: 't2', ABHAProfile: { phrAddress: ['real@sbx'], mobile: onProfile } }
            });
            const svc = new AbdmAbhaService({ relay });
            await svc.requestEnrollmentOtp({ via: 'aadhaar', identifier: '123412341234', mobile: '9876543210', consent: CONSENT });
            const made = await svc.confirmEnrollmentOtp('t', '482916');
            expect(made.txnId).toBe('t2');
            expect(made.verifyMobile).toBe(verifyMobile);
        }
    });

    it('sends and verifies a code for a communication mobile and for an email', async () => {
        const relay = liveRelay({
            '/v3/enrollment/request/otp': { txnId: 'c-1' },
            '/v3/enrollment/auth/byAbdm': { authResult: 'success' }
        });
        const svc = new AbdmAbhaService({ relay });
        for (const [kind, value, sent] of [['mobile', '98765 43210', '9876543210'], ['email', ' a.b@example.org ', 'a.b@example.org']] as const) {
            relay.send.mockClear();
            expect(await svc.requestContactOtp('t', kind, value)).toEqual({ txnId: 'c-1', mock: false });
            const request = relay.send.mock.calls.find((c: any[]) => c[2] === '/v3/enrollment/request/otp') as any[];
            expect(request[3]).toMatchObject({ txnId: 't', scope: ['abha-enrol', `${kind}-verify`], loginHint: kind, otpSystem: 'abdm' });
            expect(decrypt(request[3].loginId)).toBe(sent);
            expect(await svc.verifyContactOtp('c-1', kind, '482916')).toEqual({ mock: false });
            const verify = relay.send.mock.calls.find((c: any[]) => c[2] === '/v3/enrollment/auth/byAbdm') as any[];
            expect(verify[3].scope).toEqual(['abha-enrol', `${kind}-verify`]);
            expect(verify[3].authData.otp.txnId).toBe('c-1');
            expect(decrypt(verify[3].authData.otp.otpValue)).toBe('482916');
        }
    });

    it('refuses bad contact input before calling ABDM, and reports a wrong code', async () => {
        const relay = liveRelay({ '/v3/enrollment/auth/byAbdm': { authResult: 'failed', message: 'Entered OTP is incorrect' } });
        const svc = new AbdmAbhaService({ relay });
        await expect(svc.requestContactOtp('t', 'mobile', '123')).rejects.toThrow('10 digits');
        await expect(svc.requestContactOtp('t', 'email', 'not-an-address')).rejects.toThrow('valid email');
        await expect(svc.requestContactOtp('', 'mobile', '9876543210')).rejects.toThrow('transaction is missing');
        await expect(svc.verifyContactOtp('t', 'mobile', '12')).rejects.toThrow('6-digit');
        expect(relay.send).not.toHaveBeenCalled();
        await expect(svc.verifyContactOtp('t', 'mobile', '482916')).rejects.toThrow('Entered OTP is incorrect');
    });

    it('lists every ABHA on a mobile and sends the code only for the chosen one', async () => {
        const relay = liveRelay({
            '/v3/profile/account/abha/search': [{ txnId: 's-1', ABHA: [
                { index: 1, ABHANumber: 'xx-xxxx-xxxx-0679', name: 'A One' },
                { index: 2, ABHANumber: 'xx-xxxx-xxxx-1111', name: 'B Two' }
            ] }],
            '/v3/profile/login/request/otp': { txnId: 's-2' },
            '/v3/profile/login/verify': { authResult: 'success', accounts: [{ ABHANumber: '91-1234-5678-9012', preferredAbhaAddress: 'b@sbx', name: 'B Two' }] }
        });
        const svc = new AbdmAbhaService({ relay });
        const found = await svc.findByMobile('9876543210');
        expect(found.txnId).toBe('s-1');
        expect(found.accounts.map(a => [a.index, a.name, a.abhaNumber])).toEqual([[1, 'A One', 'xx-xxxx-xxxx-0679'], [2, 'B Two', 'xx-xxxx-xxxx-1111']]);
        expect(relay.send.mock.calls.some((c: any[]) => c[2] === '/v3/profile/login/request/otp')).toBe(false);

        expect(await svc.requestFoundOtp('s-1', 2)).toEqual({ txnId: 's-2', mock: false });
        const request = relay.send.mock.calls.find((c: any[]) => c[2] === '/v3/profile/login/request/otp') as any[];
        expect(request[3]).toMatchObject({ txnId: 's-1', scope: ['abha-login', 'search-abha', 'mobile-verify'], loginHint: 'index', otpSystem: 'abdm' });
        expect(decrypt(request[3].loginId)).toBe('2');
        expect((await svc.verifyLoginOtp('s-2', '482916')).abhaAddress).toBe('b@sbx');
    });

    it('answers an unknown mobile with no accounts, and passes other refusals on', async () => {
        const svc = new AbdmAbhaService({ relay: liveRelay() });
        vi.spyOn(svc, 'searchAbha').mockRejectedValueOnce(new Error('ABDM request rejected (HTTP 404). User not found [ABDM-1114]'));
        expect(await svc.findByMobile('9876543210')).toEqual({ accounts: [], txnId: '', mock: false });
        vi.mocked(svc.searchAbha).mockRejectedValueOnce(new Error('ABDM request rejected (HTTP 500).'));
        await expect(svc.findByMobile('9876543210')).rejects.toThrow('500');
        await expect(svc.requestFoundOtp('', 1)).rejects.toThrow('Search again');
    });

    it('searches ABHA records by an encrypted mobile and flattens the live answer', async () => {
        const relay = liveRelay({
            '/v3/profile/account/abha/search': [{ txnId: 's-1', ABHA: [{ index: 1, ABHANumber: 'xx-xxxx-xxxx-0679', name: 'A', authMethods: ['MOBILE_OTP'] }] }]
        });
        const svc = new AbdmAbhaService({ relay });
        await expect(svc.searchAbha({ mobile: '123' })).rejects.toThrow('10 digits');
        const { results } = await svc.searchAbha({ mobile: '98765 43210' });
        expect(results).toEqual([{ index: 1, ABHANumber: 'xx-xxxx-xxxx-0679', name: 'A', authMethods: ['MOBILE_OTP'], txnId: 's-1' }]);
        const body = relay.send.mock.calls[1]![3] as any;
        expect(body.scope).toEqual(['search-abha']);
        expect(decrypt(body.mobile)).toBe('9876543210');
    });

    it('reads profile, QR, search and secondary-user routes through strict v3', async () => {
        const relay = liveRelay({
            '/v3/profile/account': { abhaAddress: 'real@abdm' },
            '/v3/profile/account/qrCode': { qrCode: 'qr-payload' }
        });
        const svc = new AbdmAbhaService({ relay });
        expect((await svc.getProfile()).profile).toMatchObject({ abhaAddress: 'real@abdm' });
        expect((await svc.getQrCode()).qrCode).toBe('qr-payload');
    });

    it('logs in by ABHA address through the PHR routes with an encrypted login ID and OTP', async () => {
        const relay = liveRelay({
            '/v3/phr/web/login/abha/request/otp': { txnId: 'live-txn-9', message: 'OTP sent' },
            '/v3/phr/web/login/abha/verify': { authResult: 'success', users: [{ abhaAddress: 'real@sbx', fullName: 'Real Patient' }] }
        });
        const svc = new AbdmAbhaService({ relay });

        expect(await svc.requestLoginOtp('real@sbx')).toEqual({ txnId: 'live-txn-9', mock: false });
        const login = relay.send.mock.calls[1]![3] as any;
        expect(relay.send.mock.calls[1]![2]).toBe('/v3/phr/web/login/abha/request/otp');
        expect(login).toMatchObject({ scope: ['abha-address-login', 'mobile-verify'], loginHint: 'abha-address', otpSystem: 'abdm' });
        expect(decrypt(login.loginId)).toBe('real@sbx');

        const verified = await svc.verifyLoginOtp('live-txn-9', '482916');
        expect(verified).toEqual({ abhaAddress: 'real@sbx', name: 'Real Patient', mock: false });
        const [, , verifyPath, verifyBody] = relay.send.mock.calls[2]! as any[];
        expect(verifyPath).toBe('/v3/phr/web/login/abha/verify');
        expect(verifyBody.scope).toEqual(['abha-address-login', 'mobile-verify']);
        expect(decrypt(verifyBody.authData.otp.otpValue)).toBe('482916');
    });

    it('logs in by ABHA number through the profile routes', async () => {
        const relay = liveRelay({
            '/v3/profile/login/request/otp': { txnId: 'live-txn-10' },
            '/v3/profile/login/verify': { authResult: 'success', accounts: [{ ABHANumber: '91-1234-5678-9012', preferredAbhaAddress: 'real@sbx', name: 'Real Patient' }] }
        });
        const svc = new AbdmAbhaService({ relay });
        await svc.requestLoginOtp('91 1234 5678 9012');
        const login = relay.send.mock.calls[1]![3] as any;
        expect(relay.send.mock.calls[1]![2]).toBe('/v3/profile/login/request/otp');
        expect(login).toMatchObject({ scope: ['abha-login', 'mobile-verify'], loginHint: 'abha-number', otpSystem: 'abdm' });
        expect(decrypt(login.loginId)).toBe('91-1234-5678-9012');
        expect(await svc.verifyLoginOtp('live-txn-10', '482916')).toEqual({ abhaAddress: 'real@sbx', abhaNumber: '91-1234-5678-9012', name: 'Real Patient', mock: false });
        expect(relay.send.mock.calls[2]![2]).toBe('/v3/profile/login/verify');
    });

    it('logs in by ABHA number with an Aadhaar OTP, keeping that scope for the verify (VRFY_ABHA_101)', async () => {
        const relay = liveRelay({
            '/v3/profile/login/request/otp': { txnId: 'a-1' },
            '/v3/profile/login/verify': { authResult: 'success', accounts: [{ ABHANumber: '91-1234-5678-9012', preferredAbhaAddress: 'real@sbx', name: 'Real Patient' }] }
        });
        const svc = new AbdmAbhaService({ relay });
        await svc.requestLoginOtp('91-1234-5678-9012', 'aadhaar');
        expect(relay.send.mock.calls[1]![3]).toMatchObject({ scope: ['abha-login', 'aadhaar-verify'], loginHint: 'abha-number', otpSystem: 'aadhaar' });
        expect((await svc.verifyLoginOtp('a-1', '482916')).abhaAddress).toBe('real@sbx');
        expect(relay.send.mock.calls[2]![2]).toBe('/v3/profile/login/verify');
        expect((relay.send.mock.calls[2]![3] as any).scope).toEqual(['abha-login', 'aadhaar-verify']);
    });

    it('refuses an Aadhaar code for an ABHA address, before calling ABDM', async () => {
        const relay = liveRelay();
        const svc = new AbdmAbhaService({ relay });
        await expect(svc.requestLoginOtp('real@sbx', 'aadhaar')).rejects.toThrow('14-digit ABHA number');
        expect(relay.send).not.toHaveBeenCalled();
    });

    it('turns a 200 with authResult "failed" into the gateway\'s message', async () => {
        const relay = liveRelay({
            '/v3/profile/login/verify': { txnId: 't', authResult: 'failed', message: 'OTP expired, please try again', accounts: [] }
        });
        const svc = new AbdmAbhaService({ relay });
        await expect(svc.verifyLoginOtp('t', '482916')).rejects.toThrow('OTP expired, please try again');
    });

    it('reads a login answer that lists addresses instead of a preferred one', async () => {
        const svc = new AbdmAbhaService({ relay: liveRelay({ '/v3/profile/login/verify': { ABHAProfile: { phrAddress: ['first@abdm'], name: 'Asha' } } }) });
        expect(await svc.verifyLoginOtp('t', '482916')).toEqual({ abhaAddress: 'first@abdm', name: 'Asha', mock: false });

        const empty = new AbdmAbhaService({ relay: liveRelay({ '/v3/profile/login/verify': {} }) });
        await expect(empty.verifyLoginOtp('t', '482916')).rejects.toThrow('could not verify');
        await expect(new AbdmAbhaService({ relay: liveRelay({ '/v3/profile/login/request/otp': {} }) }).requestLoginOtp('a@abdm'))
            .rejects.toThrow('did not return a transaction');
    });

    it('looks up an address through the PHR search', async () => {
        const relay = liveRelay({ '/v3/phr/web/login/abha/search': { exists: false } });
        const svc = new AbdmAbhaService({ relay });
        expect(await svc.lookupAddress('real@abdm')).toEqual({ exists: false, name: '', mock: false });
        expect(relay.send).toHaveBeenLastCalledWith('abha', 'POST', '/v3/phr/web/login/abha/search', { abhaAddress: 'real@abdm' });
    });

    it('fetches the card only with the patient token from a login, on the route that issued it', async () => {
        let now = 0;
        const relay = liveRelay({
            '/v3/profile/login/request/otp': { txnId: 'n-1' },
            '/v3/profile/login/verify': { authResult: 'success', token: 'user.jwt.1', expiresIn: 1800, accounts: [{ ABHANumber: '91-1234-5678-9012', preferredAbhaAddress: 'real@sbx', name: 'Real' }] },
            '/v3/phr/web/login/abha/request/otp': { txnId: 'p-1' },
            '/v3/phr/web/login/abha/verify': { authResult: 'success', token: 'user.jwt.2', users: [{ abhaAddress: 'other@sbx' }] },
            '/v3/profile/account/abha-card': { contentType: 'image/png', base64: 'iVBOR' },
            '/v3/phr/web/login/profile/abha/phr-card': { contentType: 'application/pdf', base64: 'JVBER' }
        });
        const svc = new AbdmAbhaService({ relay, nowMs: () => now });
        await expect(svc.getCard('real@sbx')).rejects.toThrow('Verify this health ID with a code first');

        await svc.requestLoginOtp('91-1234-5678-9012');
        await svc.verifyLoginOtp('n-1', '482916');
        expect(await svc.getCard('Real@SBX')).toEqual({ abhaAddress: 'Real@SBX', name: '', imageBase64: 'iVBOR', mimeType: 'image/png', mock: false });
        expect(relay.send).toHaveBeenLastCalledWith('abha', 'GET', '/v3/profile/account/abha-card', undefined, { 'x-token': 'Bearer user.jwt.1' });
        expect((await svc.getCard('91-1234-5678-9012')).imageBase64).toBe('iVBOR');

        await svc.requestLoginOtp('other@sbx');
        await svc.verifyLoginOtp('p-1', '482916');
        expect((await svc.getCard('other@sbx')).mimeType).toBe('application/pdf');
        expect(relay.send).toHaveBeenLastCalledWith('abha', 'GET', '/v3/phr/web/login/profile/abha/phr-card', undefined, { 'x-token': 'Bearer user.jwt.2' });

        now += 30 * 60 * 1000;
        await expect(svc.getCard('real@sbx')).rejects.toThrow('Verify this health ID');
    });

    it('fetches the certificate once a day, and again after invalidation', async () => {
        let now = 1_000;
        const relay = liveRelay({ '/v3/enrollment/request/otp': { txnId: 't' } });
        const svc = new AbdmAbhaService({ relay, nowMs: () => now });
        const certCalls = () => relay.send.mock.calls.filter((call) => call[2] === '/v3/profile/public/certificate').length;

        await svc.requestEnrollmentOtp({ via: 'aadhaar', identifier: '123412341234', mobile: '9876543210', consent: CONSENT });
        await svc.requestEnrollmentOtp({ via: 'aadhaar', identifier: '123412341234', mobile: '9876543210', consent: CONSENT });
        expect(certCalls()).toBe(1);

        svc.invalidateCert();
        await svc.requestEnrollmentOtp({ via: 'aadhaar', identifier: '123412341234', mobile: '9876543210', consent: CONSENT });
        expect(certCalls()).toBe(2);

        now += 25 * 60 * 60 * 1000;
        await svc.requestEnrollmentOtp({ via: 'aadhaar', identifier: '123412341234', mobile: '9876543210', consent: CONSENT });
        expect(certCalls()).toBe(3);
    });

    it('fails plainly when the certificate is unusable', async () => {
        const svc = new AbdmAbhaService({ relay: liveRelay({}, { publicKey: 'nope' }) });
        await expect(svc.requestEnrollmentOtp({ via: 'aadhaar', identifier: '123412341234', mobile: '9876543210', consent: CONSENT })).rejects.toThrow('usable public key');
    });

    it('decides mock or relay once per operation, so pairing mid-flight never sends plaintext', async () => {
        const relay = liveRelay({ '/v3/enrollment/request/otp': { txnId: 't' } });
        relay.isMockMode.mockReturnValueOnce(true);
        const svc = new AbdmAbhaService({ relay });

        const started = await svc.requestEnrollmentOtp({ via: 'aadhaar', identifier: '123412341234', mobile: '9876543210', consent: CONSENT });

        expect(started.mock).toBe(true);
        expect(relay.send).not.toHaveBeenCalled();
        expect(relay.isMockMode).toHaveBeenCalledTimes(1);
    });

    it('reads a PHR search hit, and treats "User not found" as a missing address', async () => {
        const hit = new AbdmAbhaService({ relay: liveRelay({ '/v3/phr/web/login/abha/search': { abhaAddress: 'real@sbx', fullName: 'Real Patient', authMethods: ['MOBILE_OTP'] } }) });
        expect(await hit.lookupAddress('real@sbx')).toEqual({ exists: true, name: 'Real Patient', mock: false });

        const relay = { isMockMode: () => false, send: vi.fn(async () => { throw new Error('ABDM request rejected (HTTP 400). User not found [ABDM-9999]'); }) };
        expect(await new AbdmAbhaService({ relay }).lookupAddress('nobody@sbx')).toEqual({ exists: false, name: '', mock: false });
    });

    it('passes relay errors through to the desk', async () => {
        const relay = { isMockMode: () => false, send: vi.fn(async () => { throw new Error('ABDM request rejected (HTTP 403 (path_not_allowed)).'); }) };
        const svc = new AbdmAbhaService({ relay });
        await expect(svc.lookupAddress('real@abdm')).rejects.toThrow('HTTP 403');
    });
});

describe('ABHA helpers', () => {
    it('armours a bare base64 key, keeps PEM as is, and refuses junk', () => {
        const pem = toPublicKeyPem(BARE_KEY)!;
        expect(pem.startsWith('-----BEGIN PUBLIC KEY-----\n')).toBe(true);
        expect(crypto.createPublicKey(pem).asymmetricKeyType).toBe('rsa');
        expect(toPublicKeyPem(ABHA_PUBLIC_KEY)).toBe(ABHA_PUBLIC_KEY.trim());
        expect(toPublicKeyPem('nope')).toBeNull();
    });

    it('formats 14-digit ABHA numbers and leaves addresses alone', () => {
        expect(formatAbhaNumber('91123456789012')).toBe('91-1234-5678-9012');
        expect(formatAbhaNumber('91-1234-5678-9012')).toBe('91-1234-5678-9012');
        expect(formatAbhaNumber('real@sbx')).toBeNull();
        expect(formatAbhaNumber('9112345678901')).toBeNull();
    });
});
