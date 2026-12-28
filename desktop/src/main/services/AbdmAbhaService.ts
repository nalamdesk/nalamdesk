import { AbdmRelayService, type AbdmUpstream } from './AbdmRelayService';
import type { AbdmRequestHeaders } from '../cloud/SignedCloudClient';
import { ABHA_ENROL_CONSENT, assertAbhaConsent, type AbhaConsentInput } from '../../shared/abha-consent';

export interface AbdmAbhaDeps {
    /** The relay connection; without one every call is served by the mock. */
    relay?: Pick<AbdmRelayService, 'isMockMode' | 'send'>;
    nowMs?: () => number;
    /** RSA-OAEP with ABDM's key, where Node's own is not there. */
    encrypt?: (value: string, publicKeyPem: string) => Promise<string>;
}

export interface AbdmOtpRequest {
    via: 'aadhaar' | 'mobile';
    identifier: string;
    /** Mobile number for ABHA messages; ABDM asks for it when the enrolment is confirmed. */
    mobile?: string;
    /** The patient's agreement to the ABHA terms and declarations (CRT_ABHA_102). */
    consent?: AbhaConsentInput;
}

export interface AbdmEnrolConfirm {
    /** Mobile-update verify uses auth/byAbdm; default Aadhaar enrol uses byAadhaar. */
    via?: 'byAadhaar' | 'byAbdm';
    txnId: string;
    otp: string;
}

export interface AbdmCard {
    abhaAddress: string;
    name: string;
    gender?: string;
    dateOfBirth?: string;
    imageBase64?: string;
    mimeType?: string;
    mock: boolean;
}

// Endpoint paths follow the official ABDM v3 sandbox docs and Postman
// collection (M1_ABHA_V3_AP_Is + Milestone_1_Postman_Collection_18_08_2025).
// Strict v3 only; no v0.5/v1/v2 or third-party routes.
const PATHS = {
    enrolRequestOtp: '/v3/enrollment/request/otp',
    enrolByAadhaar: '/v3/enrollment/enrol/byAadhaar',
    enrolAuthByAbdm: '/v3/enrollment/auth/byAbdm',
    enrolSuggestion: '/v3/enrollment/enrol/suggestion',
    enrolAbhaAddress: '/v3/enrollment/enrol/abha-address',
    loginRequestOtp: '/v3/profile/login/request/otp',
    loginVerify: '/v3/profile/login/verify',
    loginVerifyUser: '/v3/profile/login/verify/user',
    loginSearch: '/v3/profile/login/search',
    // Login and lookup by ABHA address live under the PHR routes; the
    // profile login takes an ABHA number only (confirmed live, #152).
    phrLoginRequestOtp: '/v3/phr/web/login/abha/request/otp',
    phrLoginVerify: '/v3/phr/web/login/abha/verify',
    phrSearch: '/v3/phr/web/login/abha/search',
    profileAccount: '/v3/profile/account',
    profileQrCode: '/v3/profile/account/qrCode',
    abhaCard: '/v3/profile/account/abha-card',
    // Card for a session from an ABHA address login (X-token from the PHR route).
    phrCard: '/v3/phr/web/login/profile/abha/phr-card',
    profileRequestOtp: '/v3/profile/account/request/otp',
    abhaSearch: '/v3/profile/account/abha/search',
    // ABHA public key for encrypting Aadhaar, mobile, login IDs and OTPs.
    authCert: '/v3/profile/public/certificate'
};

// Every ABHA call goes to the ABHA host through the relay.
const UPSTREAM: AbdmUpstream = 'abha';

type Snapshot = { mock: boolean };

// Gateway certificates rotate infrequently; refetch at most daily.
const CERT_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

// The first array found under one of `keys`, else the body itself when it is
// an array, else an empty list. ABDM answers some lists in either shape.
function firstArray(json: any, keys: readonly string[]): any[] {
    for (const key of keys) {
        if (Array.isArray(json?.[key])) return json[key];
    }
    return Array.isArray(json) ? json : [];
}

// ABDM v3 request vocabulary, as the sandbox accepts it (#152).
const ABHA_NUMBER = /^\d{14}$/;

/** `91-1234-5678-9012` for 14 digits typed with or without dashes or spaces, else null. */
export function formatAbhaNumber(value: string): string | null {
    const digits = String(value || '').replace(/[\s-]/g, '');
    if (!ABHA_NUMBER.test(digits)) return null;
    return `${digits.slice(0, 2)}-${digits.slice(2, 6)}-${digits.slice(6, 10)}-${digits.slice(10)}`;
}

/** ABDM sends the ABHA key as bare base64 SPKI; Node wants PEM. */
export function toPublicKeyPem(raw: string): string | null {
    const value = String(raw || '').trim();
    if (value.includes('BEGIN PUBLIC KEY')) return value;
    const body = value.replace(/\s+/g, '');
    if (body.length < 200 || !/^[A-Za-z0-9+/]+=*$/.test(body)) return null;
    return `-----BEGIN PUBLIC KEY-----\n${body.match(/.{1,64}/g)!.join('\n')}\n-----END PUBLIC KEY-----\n`;
}

function fullName(person: any): string {
    return String(
        person?.name || person?.fullName
        || [person?.firstName, person?.middleName, person?.lastName].filter(Boolean).join(' ')
        || ''
    ).replace(/\s+/g, ' ').trim();
}

/** Login verify answers 200 with authResult "failed" for a wrong or expired code. */
function assertAuthSucceeded(json: any): void {
    const result = String(json?.authResult || '').toLowerCase();
    if (result && result !== 'success') {
        throw new Error(String(json?.message || '').trim() || 'ABDM did not accept the code. Please retry.');
    }
}

export interface AbhaEnrolled {
    abhaAddress: string;
    abhaNumber?: string;
    name: string;
    mock: boolean;
    txnId?: string;
    verifyMobile?: boolean;
}

export type AbhaContact = 'mobile' | 'email';

export interface AbhaFoundAccount {
    index: number;
    name: string;
    abhaNumber: string;
    abhaAddress: string;
}

function requireEnrolTxn(txnId: string): string {
    const txn = String(txnId || '').trim();
    if (!txn) throw new Error('Enrollment transaction is missing. Request a new code.');
    return txn;
}

/** Whether the profile's mobile (whole or masked) is the one the desk gave. */
function sameMobile(onProfile: unknown, given: string): boolean {
    const tail = String(onProfile || '').replace(/\D/g, '').slice(-4);
    return !!tail && given.endsWith(tail);
}

const MOCK_OTP_HINT = 'Mock gateway: any 6-digit code is accepted.';

/**
 * ABHA enrollment, verification, and card fetch (main process).
 * Live calls go through the NalamDesk relay, which adds the ABDM token (#160);
 * until this computer is paired every call is served by the sandbox-shaped
 * mock responder, flagged on every result.
 */
export class AbdmAbhaService {
    private certCache: { pem: string; fetchedAt: number } | null = null;
    // Mock-mode login transactions, keyed so verification links back to the
    // address the code was requested for (the mock responder is stateless).
    private mockLoginTxns = new Map<string, string>();
    // Which login route issued a live transaction, so verification goes to
    // the matching verify route; and the mobile an enrolment was started with.
    private loginRoutes = new Map<string, 'profile' | 'profile-aadhaar' | 'phr'>();
    private enrolMobiles = new Map<string, string>();
    // The patient's own token from a live login or enrolment, by ABHA
    // address, so the card can be fetched right after. Memory only, never
    // stored, and dropped at ABDM's expiry.
    private userTokens = new Map<string, { token: string; route: 'profile' | 'phr'; expiresAt: number }>();

    private rememberUserToken(addresses: string[], token: unknown, expiresIn: unknown, route: 'profile' | 'phr'): void {
        const value = String(token || '').trim();
        if (!value) return;
        const ttlMs = Number(expiresIn) > 0 ? Number(expiresIn) * 1000 : 30 * 60 * 1000;
        for (const address of addresses) {
            const key = String(address || '').trim().toLowerCase();
            if (key) this.userTokens.set(key, { token: value, route, expiresAt: this.nowMs() + ttlMs - 60_000 });
        }
    }

    private userToken(address: string): { token: string; route: 'profile' | 'phr' } | null {
        const key = address.trim().toLowerCase();
        const entry = this.userTokens.get(key);
        if (!entry) return null;
        if (this.nowMs() >= entry.expiresAt) {
            this.userTokens.delete(key);
            return null;
        }
        return entry;
    }

    constructor(private readonly deps: AbdmAbhaDeps = {}) { }

    private nowMs(): number {
        return this.deps.nowMs ? this.deps.nowMs() : Date.now();
    }

    // Mock or relay is decided once per operation, so pairing changing
    // mid-flight can never send a mock-shaped (unencrypted) value to ABDM.
    private resolveSnapshot(): Snapshot {
        return { mock: this.deps.relay ? this.deps.relay.isMockMode() : true };
    }

    /** Drops the cached ABHA certificate (call when pairing changes). */
    invalidateCert(): void {
        this.certCache = null;
    }

    private async authorized(
        path: string,
        body: unknown,
        method: 'GET' | 'POST' = 'POST',
        snapshot: Snapshot = this.resolveSnapshot(),
        headers?: AbdmRequestHeaders
    ): Promise<{ json: any; mock: boolean }> {
        if (snapshot.mock || !this.deps.relay) {
            return { json: this.mockRespond(path, body), mock: true };
        }
        const payload = method === 'GET' ? undefined : body || {};
        const json = headers
            ? await this.deps.relay.send(UPSTREAM, method, path, payload, headers)
            : await this.deps.relay.send(UPSTREAM, method, path, payload);
        return { json, mock: false };
    }

    // RSA-encrypts a value on live calls; mock traffic stays plaintext.
    private async sealed(value: string, snapshot: Snapshot): Promise<string> {
        if (snapshot.mock) return value;
        return (this.deps.encrypt ?? AbdmRelayService.encryptWithPublicKey)(value, await this.getGatewayPublicKey(snapshot));
    }

    // Fetches (and caches) the ABHA public key used to encrypt enrollment
    // identifiers on live calls. Mock sessions never reach this path.
    private async getGatewayPublicKey(snapshot: Snapshot): Promise<string> {
        const cached = this.certCache;
        if (cached && this.nowMs() - cached.fetchedAt < CERT_CACHE_TTL_MS) {
            return cached.pem;
        }
        const { json } = await this.authorized(PATHS.authCert, null, 'GET', snapshot);
        const pem = toPublicKeyPem(String(json?.publicKey || json?.public_key || json?.cert || ''));
        if (!pem) {
            throw new Error('ABDM gateway did not return a usable public key.');
        }
        this.certCache = { pem, fetchedAt: this.nowMs() };
        return pem;
    }

    /**
     * Starts enrollment: sends an OTP to the mobile linked with an Aadhaar
     * number (v3 request/otp). ABDM v3 has no mobile-only ABHA enrolment; a
     * mobile number is verified later through auth/byAbdm, so a mobile start
     * is refused here rather than confirmed against the Aadhaar route.
     */
    async requestEnrollmentOtp(request: AbdmOtpRequest): Promise<{ txnId: string; mock: boolean; hint?: string }> {
        if (request?.via === 'mobile') {
            throw new Error('ABHA enrolment starts with an Aadhaar number in ABDM v3. Enter the patient\'s Aadhaar number.');
        }
        const identifier = String(request?.identifier || '').replace(/\D/g, '');
        if (identifier.length !== 12) {
            throw new Error('Aadhaar number must be 12 digits.');
        }
        // Nothing about the Aadhaar number leaves this computer before consent.
        assertAbhaConsent(request?.consent);
        // ABDM v3 enrol/byAadhaar refuses a request without authData.otp.mobile
        // ("Invalid Mobile Number", seen live in #152), so it is required here,
        // before the Aadhaar OTP is spent (#265).
        const mobile = String(request?.mobile || '').replace(/\D/g, '').slice(-10);
        if (mobile.length !== 10) {
            throw new Error('Mobile number must be 10 digits. ABDM needs it to create the ABHA.');
        }
        // Live identifiers travel RSA-encrypted; mock traffic stays plaintext.
        // The session is resolved once so the decision and the request agree.
        const snapshot = this.resolveSnapshot();
        const { json, mock } = await this.authorized(PATHS.enrolRequestOtp, {
            txnId: '',
            scope: ['abha-enrol'],
            loginHint: 'aadhaar',
            loginId: await this.sealed(identifier, snapshot),
            otpSystem: 'aadhaar'
        }, 'POST', snapshot);
        const txnId = String(json?.txnId || json?.txn_id || '');
        if (!txnId) throw new Error('ABDM enrollment did not return a transaction.');
        this.enrolMobiles.set(txnId, mobile);
        return mock ? { txnId, mock, hint: MOCK_OTP_HINT } : { txnId, mock };
    }

    /** Verifies the enrollment OTP; returns the created health ID and name. */
    async confirmEnrollmentOtp(txnId: string, otp: string): Promise<AbhaEnrolled>;
    async confirmEnrollmentOtp(input: AbdmEnrolConfirm): Promise<AbhaEnrolled>;
    async confirmEnrollmentOtp(txnIdOrInput: string | AbdmEnrolConfirm, otp?: string): Promise<AbhaEnrolled> {
        const input: AbdmEnrolConfirm = typeof txnIdOrInput === 'string'
            ? { txnId: txnIdOrInput, otp: otp ?? '' }
            : txnIdOrInput;
        const via = input?.via === 'byAbdm' ? 'byAbdm' : 'byAadhaar';
        const txnId = String(input?.txnId || '').trim();
        if (!txnId) throw new Error('Enrollment transaction is missing. Request a new code.');
        const code = String(input?.otp || '').replace(/\D/g, '');
        if (code.length !== 6) throw new Error('The 6-digit code is required.');
        const snapshot = this.resolveSnapshot();
        const otpValue = await this.sealed(code, snapshot);
        const mobile = this.enrolMobiles.get(txnId);
        if (via === 'byAadhaar' && !mobile) {
            // The mobile lives with the transaction in memory; after a restart it
            // is gone, and ABDM would refuse the request anyway.
            throw new Error('This code was requested before NalamDesk restarted. Go back and request a new code.');
        }
        const body = via === 'byAbdm'
            ? { scope: ['abha-enrol', 'mobile-verify'], authData: { authMethods: ['otp'], otp: { txnId, otpValue } } }
            : {
                authData: { authMethods: ['otp'], otp: { txnId, otpValue, mobile } },
                consent: { ...ABHA_ENROL_CONSENT }
            };
        const path = via === 'byAbdm' ? PATHS.enrolAuthByAbdm : PATHS.enrolByAadhaar;
        const { json, mock } = await this.authorized(path, body, 'POST', snapshot);
        assertAuthSucceeded(json);
        const profile = json?.ABHAProfile || {};
        const abhaAddress = String(
            profile.preferredAbhaAddress
            || (Array.isArray(profile.phrAddress) ? profile.phrAddress[0] : '')
            || json?.abhaAddress || json?.abha_address
            || profile.ABHANumber || ''
        ).trim();
        if (!abhaAddress) throw new Error('ABDM could not create the health ID. Please retry.');
        this.enrolMobiles.delete(txnId);
        if (!mock) {
            this.rememberUserToken([abhaAddress, profile.ABHANumber], json?.tokens?.token ?? json?.token, json?.tokens?.expiresIn ?? json?.expiresIn, 'profile');
        }
        return {
            abhaAddress,
            abhaNumber: formatAbhaNumber(String(profile.ABHANumber || '')) || undefined,
            name: fullName(profile) || String(json?.name || '').trim(),
            mock,
            // What the desk needs for the steps after creation.
            ...(!mock && via === 'byAadhaar' ? {
                txnId: String(json?.txnId || txnId),
                ...(sameMobile(profile.mobile, mobile!) ? {} : { verifyMobile: true })
            } : {})
        };
    }

    /**
     * After creation: sends a code to a communication mobile or an email, so
     * ABDM can attach it to the ABHA (CRT_ABHA_109, email verification).
     */
    async requestContactOtp(txnId: string, kind: AbhaContact, value: string): Promise<{ txnId: string; mock: boolean }> {
        const txn = requireEnrolTxn(txnId);
        const text = String(value || '').trim();
        const loginId = kind === 'email' ? text : text.replace(/\D/g, '').slice(-10);
        if (kind === 'email' ? !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(loginId) : loginId.length !== 10) {
            throw new Error(kind === 'email' ? 'Enter a valid email address.' : 'Mobile number must be 10 digits.');
        }
        const snapshot = this.resolveSnapshot();
        const { json, mock } = await this.authorized(PATHS.enrolRequestOtp, {
            txnId: txn,
            scope: ['abha-enrol', `${kind}-verify`],
            loginHint: kind,
            loginId: await this.sealed(loginId, snapshot),
            otpSystem: 'abdm'
        }, 'POST', snapshot);
        return { txnId: String(json?.txnId || txn), mock };
    }

    /** Verifies the code sent by requestContactOtp. */
    async verifyContactOtp(txnId: string, kind: AbhaContact, otp: string): Promise<{ mock: boolean }> {
        const txn = requireEnrolTxn(txnId);
        const code = String(otp || '').replace(/\D/g, '');
        if (code.length !== 6) throw new Error('The 6-digit code is required.');
        const snapshot = this.resolveSnapshot();
        const { json, mock } = await this.authorized(PATHS.enrolAuthByAbdm, {
            scope: ['abha-enrol', `${kind}-verify`],
            authData: { authMethods: ['otp'], otp: { txnId: txn, otpValue: await this.sealed(code, snapshot) } }
        }, 'POST', snapshot);
        assertAuthSucceeded(json);
        return { mock };
    }

    /** Lists the ABHAs on a mobile, so staff choose one before any code is sent. */
    async findByMobile(mobile: string): Promise<{ accounts: AbhaFoundAccount[]; txnId: string; mock: boolean }> {
        let found: { results: any[]; mock: boolean };
        try {
            found = await this.searchAbha({ mobile });
        } catch (error) {
            if (error instanceof Error && /ABDM-1114|user not found/i.test(error.message)) return { accounts: [], txnId: '', mock: false };
            throw error;
        }
        return {
            accounts: found.results.map((row: any, i: number) => ({
                index: Number(row?.index ?? i + 1),
                name: fullName(row) || String(row?.name || '').trim(),
                abhaNumber: String(row?.ABHANumber || row?.abhaNumber || '').trim(),
                abhaAddress: String(row?.abhaAddress || row?.preferredAbhaAddress || '').trim()
            })),
            txnId: String(found.results[0]?.txnId || ''),
            mock: found.mock
        };
    }

    /** Sends the login code for the account chosen from findByMobile. */
    async requestFoundOtp(txnId: string, index: number): Promise<{ txnId: string; mock: boolean }> {
        const search = String(txnId || '').trim();
        if (!search || !Number.isInteger(index) || index <= 0) throw new Error('Search again and choose an ABHA.');
        const snapshot = this.resolveSnapshot();
        const { json, mock } = await this.authorized(PATHS.loginRequestOtp, {
            scope: ['abha-login', 'search-abha', 'mobile-verify'],
            loginHint: 'index',
            loginId: await this.sealed(String(index), snapshot),
            otpSystem: 'abdm',
            txnId: search
        }, 'POST', snapshot);
        const next = String(json?.txnId || search);
        if (mock) this.mockLoginTxns.set(next, 'demo.patient@sbx');
        else this.loginRoutes.set(next, 'profile');
        return { txnId: next, mock };
    }

    /**
     * Starts profile login: sends an OTP for an existing health ID. `via`
     * 'aadhaar' sends it to the Aadhaar-linked mobile (ABHA number only,
     * VRFY_ABHA_101); otherwise it goes to the ABHA's mobile.
     */
    async requestLoginOtp(abhaAddress: string, via: 'mobile' | 'aadhaar' = 'mobile'): Promise<{ txnId: string; mock: boolean; hint?: string }> {
        const address = String(abhaAddress || '').trim();
        if (!address) throw new Error('Health ID is required.');
        // An ABHA number logs in through the profile route; an ABHA address
        // through the PHR route.
        const snapshot = this.resolveSnapshot();
        const number = formatAbhaNumber(address);
        const aadhaar = via === 'aadhaar';
        if (aadhaar && !number) throw new Error('An Aadhaar code needs the 14-digit ABHA number.');
        const route: 'profile' | 'phr' = number ? 'profile' : 'phr';
        const loginId = await this.sealed(number || address, snapshot);
        const { json, mock } = await this.authorized(
            route === 'profile' ? PATHS.loginRequestOtp : PATHS.phrLoginRequestOtp,
            {
                scope: route === 'profile' ? ['abha-login', aadhaar ? 'aadhaar-verify' : 'mobile-verify'] : ['abha-address-login', 'mobile-verify'],
                loginHint: route === 'profile' ? 'abha-number' : 'abha-address',
                loginId,
                otpSystem: aadhaar ? 'aadhaar' : 'abdm'
            },
            'POST',
            snapshot
        );
        const txnId = String(json?.txnId || json?.txn_id || '');
        if (!txnId) throw new Error('ABDM login did not return a transaction.');
        if (mock) this.mockLoginTxns.set(txnId, address);
        else this.loginRoutes.set(txnId, aadhaar ? 'profile-aadhaar' : route);
        return mock ? { txnId, mock, hint: MOCK_OTP_HINT } : { txnId, mock };
    }

    /** Verifies the login OTP; returns the health ID and holder name. */
    async verifyLoginOtp(txnId: string, otp: string): Promise<{ abhaAddress: string; abhaNumber?: string; name: string; mock: boolean }> {
        if (!String(txnId || '').trim()) throw new Error('Login transaction is missing. Request a new code.');
        const code = String(otp || '').replace(/\D/g, '');
        if (code.length !== 6) throw new Error('The 6-digit code is required.');
        const snapshot = this.resolveSnapshot();
        // ABDM requires RSA-encrypted OTPs on live calls; mock stays plaintext.
        const otpValue = await this.sealed(code, snapshot);
        const stored = this.loginRoutes.get(txnId) || 'profile';
        const route: 'profile' | 'phr' = stored === 'phr' ? 'phr' : 'profile';
        const { json, mock } = await this.authorized(route === 'profile' ? PATHS.loginVerify : PATHS.phrLoginVerify, {
            scope: route === 'profile' ? ['abha-login', stored === 'profile-aadhaar' ? 'aadhaar-verify' : 'mobile-verify'] : ['abha-address-login', 'mobile-verify'],
            authData: { authMethods: ['otp'], otp: { txnId, otpValue } }
        }, 'POST', snapshot);
        if (mock) {
            const address = this.mockLoginTxns.get(txnId)
                || String(json?.ABHAProfile?.preferredAbhaAddress
                    || json?.ABHAProfile?.phrAddress?.[0] || '').trim();
            if (!address) throw new Error('ABDM could not verify the health ID. Please retry.');
            return { abhaAddress: address, name: 'Demo Patient', mock };
        }
        assertAuthSucceeded(json);
        this.loginRoutes.delete(txnId);
        // Profile login lists `accounts`, PHR login `users`; older shapes
        // carry an ABHAProfile.
        const account = (Array.isArray(json?.accounts) && json.accounts[0])
            || (Array.isArray(json?.users) && json.users[0])
            || json?.ABHAProfile || {};
        const abhaAddress = String(
            account.preferredAbhaAddress || account.abhaAddress
            || (Array.isArray(account.phrAddress) ? account.phrAddress[0] : '')
            || json?.abhaAddress || json?.abha_address
            || account.ABHANumber || account.abhaNumber || ''
        ).trim();
        if (!abhaAddress) throw new Error('ABDM could not verify the health ID. Please retry.');
        this.rememberUserToken(
            [abhaAddress, account.ABHANumber, account.abhaNumber],
            json?.token ?? json?.tokens?.token,
            json?.expiresIn ?? json?.tokens?.expiresIn,
            route
        );
        const abhaNumber = formatAbhaNumber(String(account.ABHANumber || account.abhaNumber || '')) || undefined;
        return { abhaAddress, abhaNumber, name: fullName(account) || String(json?.name || '').trim(), mock };
    }

    /** Checks whether a health ID exists and returns the holder name. */
    async lookupAddress(abhaAddress: string): Promise<{ exists: boolean; name: string; mock: boolean }> {
        const address = String(abhaAddress || '').trim();
        if (!address) throw new Error('Health ID is required.');
        // The PHR search takes addresses only; ABDM answers a bare HTTP 400
        // to an ABHA number, which is verified by a login code instead.
        if (formatAbhaNumber(address)) throw new Error('An ABHA number is checked with a login code, not a search. Use "Verify" to send the code.');
        // PHR search needs no patient token; an unknown address is an error
        // answer ("User not found"), which reads as not found here.
        let result: { json: any; mock: boolean };
        try {
            result = await this.authorized(PATHS.phrSearch, { abhaAddress: address });
        } catch (error) {
            if (error instanceof Error && /user not found/i.test(error.message)) return { exists: false, name: '', mock: false };
            throw error;
        }
        const { json, mock } = result;
        if (json && (json.exists === false || json.found === false)) {
            return { exists: false, name: '', mock };
        }
        return { exists: true, name: fullName(json), mock };
    }

    /** Fetches the address suggestions offered during enrollment (v3 suggestion). */
    async suggestAbhaAddresses(txnId: string): Promise<{ suggestions: string[]; mock: boolean }> {
        const txn = String(txnId || '').trim();
        if (!txn) throw new Error('Enrollment transaction is missing. Request a new code.');
        // ABDM reads the enrolment transaction from this header on the GET.
        const { json, mock } = await this.authorized(PATHS.enrolSuggestion, null, 'GET', this.resolveSnapshot(), { 'transaction_id': txn });
        const list = firstArray(json, ['abhaAddressList', 'abhaAddresses', 'suggestions']);
        return { suggestions: list.map((s: unknown) => String(s ?? '').trim()).filter(Boolean), mock };
    }

    /**
     * Registers the chosen ABHA address for the enrollment transaction (v3
     * abha-address). `previous` is the address shown so far: its patient
     * session then serves the card under the new address too.
     */
    async setEnrolAbhaAddress(txnId: string, abhaAddress: string, previous = ''): Promise<{ abhaAddress: string; mock: boolean }> {
        const txn = requireEnrolTxn(txnId);
        const address = String(abhaAddress || '').trim();
        if (!address) throw new Error('ABHA address is required.');
        const local = address.split('@')[0];
        const { json, mock } = await this.authorized(PATHS.enrolAbhaAddress, { txnId: txn, abhaAddress: local, preferred: 1 });
        const saved = String(json?.preferredAbhaAddress || '').trim()
            || (previous.includes('@') ? `${local}@${previous.split('@')[1]}` : address);
        const session = this.userToken(previous);
        if (session) this.userTokens.set(saved.toLowerCase(), this.userTokens.get(previous.trim().toLowerCase())!);
        return { abhaAddress: saved, mock };
    }

    /** Finds ABHA records matching the given identifiers (v3 abha/search). */
    async searchAbha(criteria: Record<string, string>): Promise<{ results: any[]; mock: boolean }> {
        const mobileDigits = String(criteria?.['mobile'] || '').replace(/\D/g, '').slice(-10);
        if (mobileDigits.length !== 10) throw new Error('Mobile number must be 10 digits.');
        const snapshot = this.resolveSnapshot();
        const { json, mock } = await this.authorized(PATHS.abhaSearch, {
            scope: ['search-abha'],
            mobile: await this.sealed(mobileDigits, snapshot)
        }, 'POST', snapshot);
        // Live answers are [{ txnId, ABHA: [...] }]; keep the txnId on each row
        // so a login can follow from the chosen record.
        const live = Array.isArray(json) ? json.flatMap((group: any) =>
            (Array.isArray(group?.ABHA) ? group.ABHA : []).map((row: any) => ({ ...row, txnId: group.txnId }))) : [];
        const results = live.length ? live : firstArray(json, ['results', 'abhaProfiles']);
        return { results, mock };
    }

    /** Reads the profile for the logged-in session token (v3 profile/account). */
    async getProfile(): Promise<{ profile: any; mock: boolean }> {
        const { json, mock } = await this.authorized(PATHS.profileAccount, null, 'GET');
        return { profile: json, mock };
    }

    /** Fetches the QR code payload for the logged-in profile (v3 qrCode). */
    async getQrCode(): Promise<{ qrCode: string | null; mock: boolean }> {
        const { json, mock } = await this.authorized(PATHS.profileQrCode, null, 'GET');
        const qr = json?.qrCode ?? json?.qr_code ?? json?.qr ?? null;
        return { qrCode: typeof qr === 'string' && qr ? qr : null, mock };
    }

    /** Sends a profile OTP for email/mobile update, re-KYC, password or delete flows (v3 account/request/otp). */
    async requestProfileOtp(purpose: string): Promise<{ txnId: string; mock: boolean }> {
        const { json, mock } = await this.authorized(PATHS.profileRequestOtp, { purpose: String(purpose || '').trim() || 'update' });
        const txnId = String(json?.txnId || json?.txn_id || '');
        if (!txnId) throw new Error('ABDM did not return a transaction.');
        return { txnId, mock };
    }

    /** Searches login auth methods before an address login (v3 login/search). */
    async searchLoginMethods(query: Record<string, string>): Promise<{ methods: any; mock: boolean }> {
        const { json, mock } = await this.authorized(PATHS.loginSearch, query || {});
        return { methods: json, mock };
    }

    /** Verifies a login OTP for a secondary user of the same device (v3 login/verify/user). */
    async verifySecondaryUser(txnId: string, otp: string): Promise<{ abhaAddress: string; abhaNumber?: string; name: string; mock: boolean }> {
        if (!String(txnId || '').trim()) throw new Error('Login transaction is missing. Request a new code.');
        const code = String(otp || '').replace(/\D/g, '');
        if (code.length !== 6) throw new Error('The 6-digit code is required.');
        const { json, mock } = await this.authorized(PATHS.loginVerifyUser, { txnId: txnId.trim(), otp: code });
        const abhaAddress = String(json?.abhaAddress || json?.abha_address || '').trim();
        if (!abhaAddress) throw new Error('ABDM could not verify the health ID. Please retry.');
        return { abhaAddress, name: String(json?.name || '').trim(), mock };
    }

    /** Fetches the printable health ID card for a verified address. */
    async getCard(abhaAddress: string): Promise<AbdmCard> {
        const address = String(abhaAddress || '').trim();
        if (!address) throw new Error('Health ID is required.');
        const snapshot = this.resolveSnapshot();
        if (!snapshot.mock) {
            // ABDM serves the card only to the patient's own session.
            const session = this.userToken(address);
            if (!session) throw new Error('Verify this health ID with a code first, then fetch the card.');
            const { json } = await this.authorized(
                session.route === 'phr' ? PATHS.phrCard : PATHS.abhaCard,
                null,
                'GET',
                snapshot,
                { 'x-token': `Bearer ${session.token}` }
            );
            if (json?.base64) {
                return { abhaAddress: address, name: '', imageBase64: json.base64, mimeType: json.contentType || 'image/png', mock: false };
            }
            return {
                abhaAddress: address,
                name: fullName(json),
                gender: String(json?.gender || '').trim() || undefined,
                dateOfBirth: String(json?.dateOfBirth || json?.dob || '').trim() || undefined,
                imageBase64: json?.imageBase64 || json?.image || undefined,
                mimeType: json?.mimeType || undefined,
                mock: false
            };
        }
        const { json, mock } = await this.authorized(PATHS.abhaCard, { abhaAddress: address }, 'GET', snapshot);
        return {
            abhaAddress: address,
            name: String(json?.name || '').trim(),
            gender: String(json?.gender || '').trim() || undefined,
            dateOfBirth: String(json?.dateOfBirth || json?.dob || '').trim() || undefined,
            imageBase64: json?.imageBase64 || json?.image || undefined,
            mimeType: json?.mimeType || undefined,
            mock
        };
    }

    // Sandbox-shaped fake backend. Accepts any 6-digit OTP; invents stable
    // demo values derived from the transaction so repeated calls agree.
    private mockRespond(path: string, body: any): any {
        const now = this.nowMs();
        if (path === PATHS.enrolRequestOtp) {
            return { txnId: `mock-txn-${now}` };
        }
        if (path === PATHS.enrolByAadhaar || path === PATHS.enrolAuthByAbdm) {
            const tail = String(body?.txnId || now).slice(-4);
            return { abhaAddress: `demo.patient${tail}@sbx`, name: 'Demo Patient' };
        }
        if (path === PATHS.enrolSuggestion) {
            return { abhaAddresses: ['demo.patient@sbx', 'demo.patient1@sbx'] };
        }
        if (path === PATHS.enrolAbhaAddress) {
            return { success: true };
        }
        if (path === PATHS.abhaSearch || path === PATHS.loginSearch) {
            return { results: [{ abhaAddress: 'demo.patient@sbx', name: 'Demo Patient' }] };
        }
        if (path === PATHS.profileAccount) {
            return { abhaAddress: 'demo.patient@sbx', name: 'Demo Patient' };
        }
        if (path === PATHS.profileQrCode) {
            return { qrCode: 'mock-qr-payload' };
        }
        if (path === PATHS.profileRequestOtp) {
            return { txnId: `mock-profile-${now}` };
        }
        if (path === PATHS.loginVerifyUser) {
            return { abhaAddress: 'demo.patient@sbx', name: 'Demo Patient' };
        }
        if (path === PATHS.loginRequestOtp || path === PATHS.phrLoginRequestOtp) {
            return { txnId: `mock-login-${now}` };
        }
        if (path === PATHS.loginVerify || path === PATHS.phrLoginVerify) {
            return { ABHAProfile: { preferredAbhaAddress: 'demo.patient@sbx', name: 'Demo Patient' } };
        }
        if (path === PATHS.phrSearch) {
            const address = String(body?.abhaAddress || '');
            if (!address || address.startsWith('unknown')) return { exists: false };
            return { abhaAddress: address, fullName: 'Demo Patient' };
        }
        if (path === PATHS.abhaCard) {
            return { name: 'Demo Patient', gender: 'Female', dateOfBirth: '1990-05-14' };
        }
        return {};
    }
}
