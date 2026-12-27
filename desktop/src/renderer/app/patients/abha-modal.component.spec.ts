/**
 * @vitest-environment jsdom
 */
import '@angular/compiler';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { ABHA_RESEND_MAX, ABHA_RESEND_WAIT_S, AbhaModalComponent, abhaAddressRules, abhaErrorMessage, isAbhaNumber } from './abha-modal.component';
import { DataService } from '../services/api.service';
import { ABHA_DRAFT_TTL_MS, AbhaDraftService, clearAbhaDrafts } from './abha-draft.service';

describe('AbhaModalComponent', () => {
    let component: AbhaModalComponent;
    let mockDataService: any;
    let drafts: AbhaDraftService;
    let dialogs: any;

    beforeEach(() => {
        mockDataService = { invoke: vi.fn() };
        clearAbhaDrafts();
        drafts = new AbhaDraftService();
        dialogs = { open: vi.fn().mockResolvedValue(true) };
        component = new AbhaModalComponent(mockDataService, drafts, dialogs);
        component.patientId = 7;
        component.patientName = 'Asha';
    });

    /** The same patient's dialog, opened again after being closed. */
    async function reopen(patientId = 7): Promise<AbhaModalComponent> {
        const next = new AbhaModalComponent(mockDataService, drafts, dialogs);
        next.patientId = patientId;
        next.patientName = 'Asha';
        await next.ngOnInit();
        return next;
    }

    it('closes part way only when confirmed, then carries on without Aadhaar or codes', async () => {
        mockDataService.invoke.mockResolvedValue(null);
        const closed: unknown[] = [];
        component.close.subscribe(() => closed.push(true));
        await component.ngOnInit();
        component.enrolled = { abhaAddress: 'asha@sbx', name: 'Asha', txnId: 't1' };
        component.step = 'card';
        component.card = { abhaAddress: 'asha@sbx', name: 'Asha' };
        component.identifier = '234123412341';
        component.otp = '482916';
        component.contactOtp = '135790';

        dialogs.open.mockResolvedValueOnce(false);
        await component.requestClose();
        expect(closed).toHaveLength(0);
        expect(dialogs.open.mock.calls[0][0].message).toContain('not linked to Asha yet');

        await component.requestClose();
        expect(closed).toHaveLength(1);
        component.ngOnDestroy();
        expect(JSON.stringify(drafts.get(7, ''))).not.toMatch(/234123412341|482916|135790/);

        const next = await reopen();
        expect(next.resumed).toBe(true);
        expect(next.step).toBe('card');
        expect(next.enrolled?.txnId).toBe('t1');
        expect(next.identifier).toBe('');
        expect(next.otp).toBe('');
        expect((await reopen(8)).step).toBe('lookup');

        next.startOver();
        expect(next.step).toBe('lookup');
        expect(drafts.get(7, '')).toBeNull();
    });

    it('forgets kept places on sign-out, also from a dialog still open', async () => {
        mockDataService.invoke.mockResolvedValue(null);
        await component.ngOnInit();
        component.step = 'otp';
        component.ngOnDestroy();
        const open = await reopen();
        clearAbhaDrafts();
        open.ngOnDestroy();
        expect((await reopen()).step).toBe('lookup');
    });

    it('drops a kept place after half an hour', async () => {
        mockDataService.invoke.mockResolvedValue(null);
        vi.useFakeTimers();
        await component.ngOnInit();
        component.step = 'otp';
        component.ngOnDestroy();
        vi.advanceTimersByTime(ABHA_DRAFT_TTL_MS);
        expect((await reopen()).step).toBe('lookup');
        vi.useRealTimers();
    });

    it('keeps the new ID when the page is left while ABDM is creating it', async () => {
        let answer!: (value: unknown) => void;
        mockDataService.invoke.mockImplementation((method: string) => method === 'abdmAbhaConfirmOtp'
            ? new Promise((resolve) => { answer = resolve; }) : Promise.resolve(null));
        await component.ngOnInit();
        component.step = 'otp';
        component.otp = '482916';
        const done = component.confirmOtp();
        await component.requestClose();
        expect(dialogs.open).not.toHaveBeenCalled();
        component.ngOnDestroy();
        answer({ abhaAddress: 'asha@sbx', name: 'Asha', txnId: 't1', verifyMobile: true });
        await done;
        expect((await reopen()).step).toBe('contact');
    });

    it('closes an untouched dialog without asking', async () => {
        const closed: unknown[] = [];
        component.close.subscribe(() => closed.push(true));
        await component.requestClose();
        expect(closed).toHaveLength(1);
        expect(dialogs.open).not.toHaveBeenCalled();
    });

    it('verifies an address and links it on confirmation', async () => {
        mockDataService.invoke.mockImplementation((method: string) => {
            if (method === 'abdmAbhaLookup') return Promise.resolve({ exists: true, name: 'Asha Worker', mock: true });
            if (method === 'abdmLinkAbha') return Promise.resolve({ id: 7 });
            return Promise.resolve(null);
        });
        const linked: any[] = [];
        const closed: any[] = [];
        component.linked.subscribe((v) => linked.push(v));
        component.close.subscribe(() => closed.push(true));

        component.address = 'asha.worker@sbx';
        await component.lookup();
        expect(component.foundName).toBe('Asha Worker');
        expect(component.mockHint).toContain('Mock');

        // Demo mode: the typed address may be kept, the mock's name may not.
        await component.link('Asha Worker');
        expect(mockDataService.invoke).toHaveBeenCalledWith('abdmLinkAbha', {
            patientId: 7,
            abhaAddress: 'asha.worker@sbx',
            abhaName: ''
        });
        expect(linked).toEqual([{ abhaAddress: 'asha.worker@sbx', abhaName: '' }]);
        expect(closed).toHaveLength(1);
    });

    it('announces demo mode as soon as the dialog opens', async () => {
        mockDataService.invoke.mockResolvedValue({ mock: true });
        await component.ngOnInit();
        expect(mockDataService.invoke).toHaveBeenCalledWith('abdmGetConfig');
        expect(component.demo).toBe(true);
    });

    it('never saves a made-up demo ID to the chart', async () => {
        component.demo = true;
        component.step = 'card';
        component.card = { abhaAddress: 'demo.patient1234@sbx', name: 'Demo Patient' };
        await component.link('Demo Patient');
        expect(mockDataService.invoke).not.toHaveBeenCalled();
    });

    it('keeps the name of a health ID ABDM really answered for', async () => {
        mockDataService.invoke.mockImplementation((method: string) =>
            Promise.resolve(method === 'abdmAbhaLookup' ? { exists: true, name: 'Asha Worker', mock: false } : { id: 7 }));
        component.address = 'asha.worker@abdm';
        await component.lookup();
        expect(component.demo).toBe(false);
        await component.link('Asha Worker');
        expect(mockDataService.invoke).toHaveBeenCalledWith('abdmLinkAbha', {
            patientId: 7, abhaAddress: 'asha.worker@abdm', abhaName: 'Asha Worker'
        });
    });

    it('saves the ABHA number ABDM returned with the verified code', async () => {
        mockDataService.invoke.mockImplementation((method: string) => {
            if (method === 'abdmAbhaConfirmLoginOtp') return Promise.resolve({ abhaAddress: 'asha@sbx', abhaNumber: '91-1234-5678-9012', name: 'Asha' });
            if (method === 'abdmAbhaCard') return Promise.resolve({ name: 'Asha' });
            return Promise.resolve({ id: 7 });
        });
        component.otpMode = 'login';
        component.txnId = 't1';
        component.otp = '482916';
        await component.confirmOtp();
        await component.link('Asha');
        expect(mockDataService.invoke).toHaveBeenCalledWith('abdmLinkAbha', {
            patientId: 7, abhaAddress: 'asha@sbx', abhaName: 'Asha', abhaNumber: '91-1234-5678-9012'
        });
    });

    it('reports a miss without blocking and offers enrollment', async () => {
        mockDataService.invoke.mockResolvedValue({ exists: false, mock: true });
        component.address = 'nobody@sbx';
        await component.lookup();
        expect(component.lookupMiss).toBe(true);
        expect(component.foundName).toBe('');
    });

    it('verifies a returning patient through the login code flow', async () => {
        mockDataService.invoke.mockImplementation((method: string) => {
            if (method === 'abdmAbhaLookup') return Promise.resolve({ exists: true, name: 'Asha Worker', mock: true });
            if (method === 'abdmAbhaRequestLoginOtp') return Promise.resolve({ txnId: 'mock-login-1', mock: true });
            if (method === 'abdmAbhaConfirmLoginOtp') return Promise.resolve({ abhaAddress: 'asha.worker@sbx', name: 'Asha Worker', mock: true });
            if (method === 'abdmAbhaCard') return Promise.resolve({ name: 'Asha Worker', mock: true });
            return Promise.resolve(null);
        });
        component.address = 'asha.worker@sbx';
        await component.lookup();
        expect(component.verifiedAddress).toBe('asha.worker@sbx');

        await component.requestLoginOtp();
        expect(mockDataService.invoke).toHaveBeenCalledWith('abdmAbhaRequestLoginOtp', { abhaAddress: 'asha.worker@sbx' });
        expect(component.step).toBe('otp');
        expect(component.otpMode).toBe('login');

        component.otp = '482916';
        await component.confirmOtp();
        expect(mockDataService.invoke).toHaveBeenCalledWith('abdmAbhaConfirmLoginOtp', { txnId: 'mock-login-1', otp: '482916' });
        expect(component.step).toBe('card');
        expect(component.card?.abhaAddress).toBe('asha.worker@sbx');
    });

    it('runs the enrollment code flow through to the printable card', async () => {
        mockDataService.invoke.mockImplementation((method: string) => {
            if (method === 'abdmAbhaRequestOtp') return Promise.resolve({ txnId: 'mock-txn-1', mock: true, hint: 'Mock hint' });
            if (method === 'abdmAbhaConfirmOtp') return Promise.resolve({ abhaAddress: 'new.id@sbx', name: 'Asha', mock: true });
            if (method === 'abdmAbhaCard') return Promise.resolve({ name: 'Asha', gender: 'Female', mock: true });
            return Promise.resolve(null);
        });
        component.step = 'enroll';
        component.identifier = '123412341234';
        component.mobile = '98765 43210';
        component.patientId = 7;
        component.patientName = 'Asha';
        component.workerName = 'Dr Rao';

        // Nothing leaves until the terms, every required declaration and both confirmations are in.
        await component.requestOtp();
        expect(mockDataService.invoke).not.toHaveBeenCalled();
        expect(component.beneficiaryConfirmation).toContain('I, Asha,');
        expect(component.workerConfirmation).toContain('I, Dr Rao,');
        agreeToConsent(component);
        component.consentDeclarations[1] = true;
        expect(component.consentComplete).toBe(false);
        component.consentDeclarations[1] = false;
        expect(component.consentComplete).toBe(true);

        await component.requestOtp();
        expect(mockDataService.invoke).toHaveBeenCalledWith('abdmAbhaRequestOtp', expect.objectContaining({
            patientId: 7,
            mobile: '98765 43210',
            consent: { termsAgreed: true, declarations: [true, false, true, true, true], workerConfirmed: true, beneficiaryConfirmed: true, beneficiaryName: 'Asha' }
        }));
        expect(component.step).toBe('otp');
        expect(component.txnId).toBe('mock-txn-1');

        component.otp = '482916';
        await component.confirmOtp();
        expect(component.step).toBe('card');
        expect(component.card).toMatchObject({ abhaAddress: 'new.id@sbx', name: 'Asha' });
    });

    it('links the generated ID from the card step', async () => {
        mockDataService.invoke.mockImplementation((method: string) => {
            if (method === 'abdmLinkAbha') return Promise.resolve({ id: 7 });
            return Promise.resolve(null);
        });
        const linked: any[] = [];
        component.linked.subscribe((v) => linked.push(v));
        component.step = 'card';
        component.card = { abhaAddress: 'new.id@sbx', name: 'Asha' };

        await component.link('Asha');

        expect(mockDataService.invoke).toHaveBeenCalledWith('abdmLinkAbha', {
            patientId: 7,
            abhaAddress: 'new.id@sbx',
            abhaName: 'Asha'
        });
        expect(linked).toEqual([{ abhaAddress: 'new.id@sbx', abhaName: 'Asha' }]);
        expect(component.linkedDone).toBe(true);
    });

    it('refuses to link an address edited after verification', async () => {
        mockDataService.invoke.mockImplementation((method: string) => {
            if (method === 'abdmAbhaLookup') return Promise.resolve({ exists: true, name: 'Asha', mock: true });
            return Promise.resolve(null);
        });
        const linked: any[] = [];
        component.linked.subscribe((v) => linked.push(v));

        component.onAddressInput('asha@sbx');
        await component.lookup();
        expect(component.foundName).toBe('Asha');

        component.onAddressInput('someone.else@sbx');
        expect(component.foundName).toBe('');
        await component.link('Someone Else');
        expect(linked).toHaveLength(0);
        expect(mockDataService.invoke).not.toHaveBeenCalledWith('abdmLinkAbha', expect.anything());
    });

    function answers(map: Record<string, any>) {
        mockDataService.invoke.mockImplementation((method: string) => {
            const value = map[method];
            return value instanceof Error ? Promise.reject(value) : Promise.resolve(value ?? null);
        });
    }

    async function enrolLive(extra: Record<string, unknown> = {}) {
        answers({
            abdmAbhaConfirmOtp: { abhaAddress: '91123456789012@sbx', abhaNumber: '91-1234-5678-9012', name: 'Asha', txnId: 'enrol-1', ...extra },
            abdmAbhaSuggest: { suggestions: ['asha.1990', 'asha_k90', 'ashak1990'] }
        });
        component.otpMode = 'enroll';
        component.txnId = 'enrol-1';
        component.otp = '482916';
        component.mobile = '9000000001';
        await component.confirmOtp();
    }

    it('offers address suggestions after a live enrolment and can keep the current one', async () => {
        await enrolLive();
        expect(component.step).toBe('address');
        expect(component.suggestions).toEqual(['asha.1990', 'asha_k90', 'ashak1990']);
        answers({ abdmAbhaCard: { name: 'Asha' } });
        await component.keepAddress();
        expect(component.step).toBe('card');
        expect(component.card).toMatchObject({ abhaAddress: '91123456789012@sbx', abhaNumber: '91-1234-5678-9012' });
        expect(mockDataService.invoke).not.toHaveBeenCalledWith('abdmAbhaSetAddress', expect.anything());
    });

    it('saves a chosen address and links it with the ABHA number', async () => {
        await enrolLive();
        answers({ abdmAbhaSetAddress: { abhaAddress: 'asha.1990@sbx' }, abdmAbhaCard: {}, abdmLinkAbha: { id: 7 } });
        component.onAddressChoice('asha.1990');
        await component.useNewAddress();
        expect(mockDataService.invoke).toHaveBeenCalledWith('abdmAbhaSetAddress', {
            txnId: 'enrol-1', abhaAddress: 'asha.1990@sbx', previous: '91123456789012@sbx'
        });
        expect(component.card?.abhaAddress).toBe('asha.1990@sbx');
        await component.link('Asha');
        expect(mockDataService.invoke).toHaveBeenCalledWith('abdmLinkAbha', {
            patientId: 7, abhaAddress: 'asha.1990@sbx', abhaName: 'Asha', abhaNumber: '91-1234-5678-9012'
        });
    });

    it('says a taken address exists and stays on the address step', async () => {
        await enrolLive();
        answers({ abdmAbhaSetAddress: new Error('ABDM request rejected (HTTP 400). ABHA address already exists') });
        component.onAddressChoice('asha.1990');
        await component.useNewAddress();
        expect(component.addressTaken).toBe(true);
        expect(component.step).toBe('address');
        component.onAddressChoice('asha.1991');
        expect(component.addressTaken).toBe(false);
    });

    it('holds an address to the NHA rules', () => {
        const ok = (local: string) => abhaAddressRules(local, '@sbx').every((r) => r.met);
        expect(['asha', 'asha.k_90', 'abcdefghij1234'].map(ok)).toEqual([true, true, true]);
        expect(['abc', 'abcdefghij12345', 'a.sh.a1', 'a_sh_a1', '.asha1', 'asha1_', 'asha-1', ''].map(ok)).not.toContain(true);
    });

    it('verifies a different communication mobile before the address step, keeping the code screen on a wrong code', async () => {
        await enrolLive({ verifyMobile: true });
        expect(component.step).toBe('contact');
        expect(component.contactValue).toBe('9000000001');
        answers({ abdmAbhaContactOtp: { txnId: 'c-1' }, abdmAbhaVerifyContact: new Error('Entered OTP is incorrect') });
        await component.sendContactOtp('mobile');
        component.contactOtp = '111111';
        await component.verifyContact('mobile');
        expect(component.error).toBe('Entered OTP is incorrect');
        expect([component.step, component.contactTxn]).toEqual(['contact', 'c-1']);

        answers({ abdmAbhaVerifyContact: { mock: false }, abdmAbhaSuggest: { suggestions: [] } });
        component.contactOtp = '482916';
        await component.verifyContact('mobile');
        expect(mockDataService.invoke).toHaveBeenCalledWith('abdmAbhaVerifyContact', { txnId: 'c-1', kind: 'mobile', otp: '482916' });
        expect(component.step).toBe('address');
    });

    it('verifies an email from the card, and drops the code when the email changes', async () => {
        await enrolLive();
        answers({ abdmAbhaCard: {}, abdmAbhaContactOtp: { txnId: 'e-1' }, abdmAbhaVerifyContact: {} });
        await component.keepAddress();
        component.openEmail();
        component.onContactInput('asha@example.org');
        await component.sendContactOtp('email');
        component.onContactInput('asha@example.com');
        expect(component.contactTxn).toBe('');
        await component.sendContactOtp('email');
        component.contactOtp = '482916';
        await component.verifyContact('email');
        expect(component.emailVerified).toBe('asha@example.com');
        expect(component.step).toBe('card');
    });

    it('lists every ABHA on a mobile and sends a code only for the chosen one', async () => {
        answers({
            abdmAbhaFindByMobile: { txnId: 's-1', accounts: [{ index: 1, name: 'A' }, { index: 2, name: 'B' }] },
            abdmAbhaFoundOtp: { txnId: 's-2' }
        });
        component.openFind();
        component.onFindMobileInput('98765 43210');
        await component.findByMobile();
        expect(component.found).toHaveLength(2);
        expect(component.foundChoice).toBeNull();
        await component.requestFoundOtp();
        expect(mockDataService.invoke).not.toHaveBeenCalledWith('abdmAbhaFoundOtp', expect.anything());

        component.foundChoice = 2;
        await component.requestFoundOtp();
        expect(mockDataService.invoke).toHaveBeenCalledWith('abdmAbhaFoundOtp', { txnId: 's-1', index: 2 });
        expect([component.step, component.otpMode, component.txnId]).toEqual(['otp', 'found', 's-2']);
        answers({ abdmAbhaConfirmLoginOtp: { abhaAddress: 'b@sbx', name: 'B' }, abdmAbhaCard: {} });
        component.otp = '482916';
        await component.confirmOtp();
        expect(component.step).toBe('card');
        expect(component.enrolled).toBeNull();
    });

    it('refuses a bad mobile without searching, and says when nothing is found', async () => {
        component.openFind();
        component.onFindMobileInput('98765abc');
        await component.findByMobile();
        expect(component.error).toBe('Please enter a valid mobile number.');
        expect(mockDataService.invoke).not.toHaveBeenCalled();
        answers({ abdmAbhaFindByMobile: { txnId: '', accounts: [] } });
        component.onFindMobileInput('9876543210');
        await component.findByMobile();
        expect(component.findMiss).toBe(true);
        expect(component.error).toBe('');
        component.onFindMobileInput('9876543211');
        expect(component.findMiss).toBe(false);
    });

    it('sends the code to the Aadhaar mobile only when chosen for an ABHA number', async () => {
        answers({ abdmAbhaRequestLoginOtp: { txnId: 't' } });
        component.onAddressInput('91-1234-5678-9012');
        expect(component.numberEntered).toBe(true);
        component.codeVia = 'aadhaar';
        await component.lookup();
        expect(mockDataService.invoke).toHaveBeenLastCalledWith('abdmAbhaRequestLoginOtp', { abhaAddress: '91-1234-5678-9012', via: 'aadhaar' });

        // The choice does not carry over to an address, which has no such option.
        component.step = 'lookup';
        component.onAddressInput('asha@sbx');
        component.verifiedAddress = 'asha@sbx';
        await component.requestLoginOtp();
        expect(mockDataService.invoke).toHaveBeenLastCalledWith('abdmAbhaRequestLoginOtp', { abhaAddress: 'asha@sbx' });
    });

    it('closes untouched without any backend calls', async () => {
        const closed: any[] = [];
        component.close.subscribe(() => closed.push(true));
        component.close.emit();
        expect(closed).toHaveLength(1);
        expect(mockDataService.invoke).not.toHaveBeenCalled();
    });

    it('guards lookup, otp, and link entries', async () => {
        component.busy = true;
        component.address = '  ';
        component.identifier = ' ';
        component.otp = '123';
        component.patientId = null;
        await component.lookup();
        await component.requestOtp();
        await component.requestLoginOtp();
        await component.confirmOtp();
        await component.showCard('');
        await component.link('Nobody');
        expect(mockDataService.invoke).not.toHaveBeenCalled();
        component.busy = false;
    });

    it('reports lookup and otp failures', async () => {
        mockDataService.invoke.mockRejectedValueOnce(new Error('gateway down'));
        component.address = 'x@sbx';
        await component.lookup();
        expect(component.error).toBe('gateway down');
        expect(component.busy).toBe(false);

        mockDataService.invoke.mockRejectedValueOnce(new Error('sms down'));
        component.identifier = '999999999999';
        component.mobile = '9876543210';
        agreeToConsent(component);
        await component.requestOtp();
        expect(component.error).toBe('sms down');

        component.verifiedAddress = 'x@sbx';
        mockDataService.invoke.mockRejectedValueOnce(new Error('login down'));
        await component.requestLoginOtp();
        expect(component.error).toBe('login down');
    });

    it('says what is missing and keeps Send Code off until consent, Aadhaar and mobile are in (#262, #265)', async () => {
        component.step = 'enroll';
        expect(component.enrolMissing).toContain('I agree');
        agreeToConsent(component);
        expect(component.enrolMissing).toContain('12-digit Aadhaar');
        component.identifier = '1234 1234 1234';
        expect(component.enrolMissing).toContain('10-digit mobile');
        component.mobile = '12345';
        expect(component.enrolMissing).toContain('10-digit mobile');
        await component.requestOtp();
        expect(mockDataService.invoke).not.toHaveBeenCalled();
        component.mobile = '+91 98765 43210';
        expect(component.enrolMissing).toBe('');
    });

    it('keeps every consent tick outside the scrolling terms box (#262)', async () => {
        TestBed.configureTestingModule({ imports: [AbhaModalComponent], providers: [{ provide: DataService, useValue: mockDataService }] });
        const fixture = TestBed.createComponent(AbhaModalComponent);
        fixture.componentInstance.patientName = 'Asha';
        fixture.componentInstance.step = 'enroll';
        fixture.detectChanges();
        await fixture.whenStable();
        fixture.detectChanges();
        const root: HTMLElement = fixture.nativeElement;
        const terms = root.querySelector('[data-testid="abha-terms"]')!;
        const consent = root.querySelector('[data-testid="abha-consent"]')!;
        expect(terms).toBeTruthy();
        expect(consent).toBeTruthy();
        expect(terms.querySelectorAll('input[type="checkbox"]').length).toBe(0);
        expect(terms.contains(consent)).toBe(false);
        // I agree + 5 declarations + worker + beneficiary.
        expect(consent.querySelectorAll('input[type="checkbox"]').length).toBe(1 + component.declarations.length + 2);
        const send = Array.from(root.querySelectorAll('button')).find(b => b.textContent?.includes('Send Code')) as HTMLButtonElement;
        expect(send.disabled).toBe(true);
        expect(root.querySelector('[data-testid="abha-missing"]')?.textContent).toContain('I agree');
        expect(root.querySelector('[data-testid="abha-mobile"]')).toBeTruthy();
        TestBed.resetTestingModule();
    });

    it('walks back one screen at a time on phones, never past a created ID', () => {
        component.step = 'enroll';
        component.consentTerms = component.consentWorker = component.consentBeneficiary = true;
        component.consentDeclarations = component.declarations.map(d => d.required);
        expect(component.screen).toBe('consent');
        component.consentRead = true;
        expect(component.screen).toBe('identity');
        component.back();
        expect(component.screen).toBe('consent');
        component.back();
        expect(component.screen).toBe('lookup');
        expect(component.canGoBack).toBe(false);

        component.enrolled = { abhaAddress: 'asha@sbx', name: 'Asha', txnId: 't1' };
        for (const step of ['contact', 'address', 'card'] as const) {
            component.step = step;
            expect(component.canGoBack).toBe(false);
        }
    });

    it('sends a new code only after a minute, and twice at most (CRT_ABHA_106)', async () => {
        vi.useFakeTimers();
        mockDataService.invoke.mockResolvedValue({ txnId: 't1' });
        component.verifiedAddress = 'asha@sbx';
        await component.requestLoginOtp();
        const sent = () => mockDataService.invoke.mock.calls.length;
        expect(sent()).toBe(1);

        await component.resend();
        expect(sent()).toBe(1);

        for (let i = 0; i < ABHA_RESEND_MAX; i++) {
            vi.advanceTimersByTime(ABHA_RESEND_WAIT_S * 1000);
            await component.resend();
        }
        expect(sent()).toBe(1 + ABHA_RESEND_MAX);

        vi.advanceTimersByTime(ABHA_RESEND_WAIT_S * 1000);
        await component.resend();
        expect(sent()).toBe(1 + ABHA_RESEND_MAX);
        component.ngOnDestroy();
        vi.useRealTimers();
    });

    it('voids verification when the address is edited', () => {
        component.verifiedAddress = 'x@sbx';
        component.foundName = 'X';
        component.onAddressInput('x@sbx');
        expect(component.verifiedAddress).toBe('x@sbx');
        component.onAddressInput('y@sbx');
        expect(component.verifiedAddress).toBe('');
        expect(component.foundName).toBe('');
        expect(component.lookupMiss).toBe(false);
    });

    it('confirms enrollment otps and reports confirm failures', async () => {
        mockDataService.invoke.mockImplementation((method: string) => {
            if (method === 'abdmAbhaConfirmOtp') return Promise.resolve({ abhaAddress: 'n@sbx', name: 'N' });
            if (method === 'abdmAbhaCard') return Promise.resolve({ name: 'N', gender: 'F' });
            return Promise.resolve(null);
        });
        component.otpMode = 'enroll';
        component.txnId = 't1';
        component.otp = '123456';
        await component.confirmOtp();
        expect(component.step).toBe('card');
        expect(component.card).toMatchObject({ abhaAddress: 'n@sbx' });

        mockDataService.invoke.mockRejectedValueOnce(new Error('bad otp'));
        component.otp = '654321';
        await component.confirmOtp();
        expect(component.error).toBe('bad otp');
    });

    it('loads cards and reports card failures', async () => {
        mockDataService.invoke.mockResolvedValue({ name: 'N', mock: true });
        await component.showCard('n@sbx', 'Fallback');
        expect(component.card).toMatchObject({ name: 'N' });
        expect(component.mockHint).toContain('Mock');

        mockDataService.invoke.mockRejectedValueOnce(new Error('card down'));
        await component.showCard('n@sbx', 'N');
        expect(component.error).toBe('card down');
    });

    it('links from the verified address and reports link failures', async () => {
        const linked: any[] = [];
        component.linked.subscribe((v) => linked.push(v));
        component.verifiedAddress = 'v@sbx';
        mockDataService.invoke.mockResolvedValue({ id: 1 });
        await component.link('');
        expect(linked).toEqual([{ abhaAddress: 'v@sbx', abhaName: '' }]);
        expect(component.linkedDone).toBe(true);

        mockDataService.invoke.mockRejectedValueOnce(new Error('link down'));
        await component.link('V');
        expect(component.error).toBe('link down');
    });

    it('prints the card through the browser', () => {
        const print = vi.spyOn(window, 'print').mockImplementation(() => undefined);
        component.printCard();
        expect(print).toHaveBeenCalled();
        print.mockRestore();
    });

    it('creates a real card document by default', () => {
        const doc = component.createCardDoc();
        expect(doc).toBeDefined();
        expect(typeof doc.text).toBe('function');
        expect(typeof doc.save).toBe('function');
    });

    it('saves ABDM\'s card image as the PDF, whole and in proportion', () => {
        const doc = {
            setFont: vi.fn(), setFontSize: vi.fn(), setTextColor: vi.fn(),
            text: vi.fn(), addImage: vi.fn(), save: vi.fn(),
            getImageProperties: vi.fn(() => ({ width: 1000, height: 500 })),
            internal: { pageSize: { getWidth: () => 120, getHeight: () => 80 } }
        };
        vi.spyOn(component, 'createCardDoc').mockReturnValue(doc as any);
        component.card = { abhaAddress: 'user name@sbx', name: 'Asha', imageBase64: 'aGVsbG8=', mimeType: 'image/png' };
        component.downloadCard();
        expect(doc.addImage).toHaveBeenCalledWith('data:image/png;base64,aGVsbG8=', 'PNG', 0, 10, 120, 60);
        expect(doc.text).not.toHaveBeenCalled();
        expect(doc.save).toHaveBeenCalledWith('abha-card-user_name@sbx.pdf');

        // An unreadable image falls back to the text card.
        doc.getImageProperties.mockImplementationOnce(() => { throw new Error('bad image'); });
        component.downloadCard();
        expect(doc.text).toHaveBeenCalledWith('user name@sbx', 10, 30);
        expect(doc.save).toHaveBeenCalledTimes(2);

        component.card = null;
        component.downloadCard();
        expect(doc.save).toHaveBeenCalledTimes(2);
    });
});

function agreeToConsent(component: AbhaModalComponent): void {
    component.consentTerms = true;
    component.consentDeclarations = component.declarations.map((d) => d.required);
    component.consentWorker = true;
    component.consentBeneficiary = true;
}

// With the ticks out of the terms box the dialog is taller than a laptop
// window; it must scroll, or Send Code ends up off-screen and unreachable.
describe('AbhaModalComponent layout', () => {
    it('lets the dialog panel scroll inside the window', () => {
        const { readFileSync } = require('node:fs') as typeof import('node:fs');
        const { resolve } = require('node:path') as typeof import('node:path');
        const source = readFileSync(resolve(__dirname, 'abha-modal.component.ts'), 'utf8');
        const start = source.indexOf('template: `') + 'template: `'.length;
        const dom = new DOMParser().parseFromString(source.slice(start, source.indexOf('`', start)), 'text/html');
        const panel = dom.querySelector('[data-testid="abha-panel"]')!;
        expect(panel.classList).toContain('max-h-full');
        expect(panel.classList).toContain('overflow-y-auto');
        expect(panel.classList).not.toContain('overflow-hidden');
        // Printing the card is not clipped by the scroll box.
        expect(source).toMatch(/max-height: none !important;\s*overflow: visible !important;/);
    });
});

describe('abhaErrorMessage', () => {
    const ipc = (message: string) => new Error(`Error invoking remote method 'db:abdmAbhaConfirmOtp': Error: ${message}`);

    it('says plainly that the Aadhaar service is down for ABDM-1206', () => {
        const text = abhaErrorMessage(ipc('ABDM request rejected (HTTP 504). Aadhaar Gateway is unavailable [ABDM-1206]'), 'Verification failed.');
        expect(text).toBe("Aadhaar's service is not answering at ABDM's end. Wait a few minutes, then send a new code and try again.");
        expect(text).not.toContain('invoking remote method');
    });

    it('says the code did not match for ABDM-1204', () => {
        expect(abhaErrorMessage(ipc('ABDM request rejected (HTTP 422). UIDAI Error code : 400 : OTP validation failed [ABDM-1204]'), 'x'))
            .toBe("The code didn't match. Check it and try again, or press Send Code for a new one (only the newest code works).");
    });

    it('names the ABDM code for other upstream 5xx errors', () => {
        expect(abhaErrorMessage(ipc('ABDM request rejected (HTTP 503). Busy [ABDM-9999]'), 'x'))
            .toBe('ABDM is not responding right now (ABDM-9999). Wait a few minutes and try again.');
        expect(abhaErrorMessage(ipc('ABDM request rejected (HTTP 502). Bad gateway'), 'x'))
            .toBe('ABDM is not responding right now. Wait a few minutes and try again.');
    });

    it('keeps other messages but drops the IPC prefix', () => {
        expect(abhaErrorMessage(ipc('Invalid OTP value'), 'x')).toBe('Invalid OTP value');
        expect(abhaErrorMessage(new Error('Plain message'), 'x')).toBe('Plain message');
    });

    it('falls back when there is no message', () => {
        expect(abhaErrorMessage(undefined, 'Verification failed.')).toBe('Verification failed.');
        expect(abhaErrorMessage(new Error(''), 'Could not send the code.')).toBe('Could not send the code.');
    });

    it('shows the friendly message in the dialog when verifying fails upstream', async () => {
        const mockDataService: any = { invoke: vi.fn().mockRejectedValue(ipc('ABDM request rejected (HTTP 504). Aadhaar Gateway is unavailable [ABDM-1206]')) };
        const component = new AbhaModalComponent(mockDataService, new AbhaDraftService(), {} as any);
        component.patientId = 7;
        component.txnId = 'txn';
        component.otp = '123456';
        await component.confirmOtp();
        expect(component.error).toContain("Aadhaar's service is not answering");
    });
});

describe('ABHA number in the lookup box', () => {
    it('recognises 14-digit ABHA numbers with or without hyphens', () => {
        expect(isAbhaNumber('91-1234-5678-9012')).toBe(true);
        expect(isAbhaNumber('91123456789012')).toBe(true);
        expect(isAbhaNumber(' 91 1234 5678 9012 ')).toBe(true);
        expect(isAbhaNumber('name@sbx')).toBe(false);
        expect(isAbhaNumber('9112345678901')).toBe(false);
        expect(isAbhaNumber('')).toBe(false);
    });

    it('sends a login code for an ABHA number instead of searching addresses', async () => {
        const mockDataService: any = { invoke: vi.fn().mockResolvedValue({ txnId: 'txn-9', mock: false }) };
        const component = new AbhaModalComponent(mockDataService, new AbhaDraftService(), {} as any);
        component.patientId = 7;
        component.address = '91-1234-5678-9012';
        await component.lookup();
        expect(mockDataService.invoke).toHaveBeenCalledTimes(1);
        expect(mockDataService.invoke).toHaveBeenCalledWith('abdmAbhaRequestLoginOtp', { abhaAddress: '91-1234-5678-9012' });
        expect(mockDataService.invoke).not.toHaveBeenCalledWith('abdmAbhaLookup', expect.anything());
        expect(component.step).toBe('otp');
        expect(component.otpMode).toBe('login');
        expect(component.txnId).toBe('txn-9');
        expect(component.busy).toBe(false);
    });

    it('still searches when an address is typed', async () => {
        const mockDataService: any = { invoke: vi.fn().mockResolvedValue({ exists: true, name: 'Asha', mock: false }) };
        const component = new AbhaModalComponent(mockDataService, new AbhaDraftService(), {} as any);
        component.address = 'asha.worker@sbx';
        await component.lookup();
        expect(mockDataService.invoke).toHaveBeenCalledWith('abdmAbhaLookup', { abhaAddress: 'asha.worker@sbx' });
        expect(component.foundName).toBe('Asha');
    });
});
