/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { CloudService } from '../services/cloud.service';
import { CloudLinkComponent, messageOf } from './cloud-link.component';

const settle = () => new Promise((resolve) => setTimeout(resolve));
const status = (patch: Partial<CloudStatus> = {}): CloudStatus => ({ state: 'unpaired', configured: true, listingEnabled: false, ...patch });

describe('CloudLinkComponent', () => {
    let cloud: any;
    let component: CloudLinkComponent;

    beforeEach(() => {
        cloud = {
            getStatus: vi.fn(async () => status()),
            requestPairing: vi.fn(async () => status({ state: 'requested', hfrId: 'IN2710000123', keyFingerprint: 'ABCD-EFGH', requestExpiresAt: 1 })),
            activatePairing: vi.fn(async () => status({ state: 'paired', hfrId: 'IN2710000123', label: 'PC', pairedAt: 1 })),
            cancelPairing: vi.fn(async () => status()),
            forgetPairing: vi.fn(async () => status()),
            enableListing: vi.fn(async () => status({ state: 'paired', listingEnabled: true })),
            disableListing: vi.fn(async () => status({ state: 'paired' })),
            onPairingChanged: vi.fn(() => () => undefined),
            syncNow: vi.fn(async () => ({ success: true, paired: true, saved: 0 }))
        };
        component = new CloudLinkComponent(cloud as CloudService, { run: (fn: () => void) => fn() } as any);
    });

    it('stays out of sight with sealed records until it knows how things stand', () => {
        expect(component.shown).toBe(true);
        Object.assign(component, { sealed: true });
        expect(component.shown).toBe(false);
        component.loadError = 'The clinic computer did not answer.';
        expect(component.shown).toBe(true);
        component.loadError = '';
        component.status = status();
        expect(component.shown).toBe(true);
        expect(component.offersBooking).toBe(true);
        component.status = status({ offered: { pairing: true, booking: false } });
        expect(component.offersBooking).toBe(false);
    });

    it('with sealed records takes the HFR ID and name from the facility', async () => {
        const data = { invoke: vi.fn(async () => ({ facilities: [{ id: 1, name: 'North Clinic', abdm_hfr_id: 'IN2710000123' }] })) };
        const auth = { getUser: () => ({ facilityId: 1 }) };
        const pair = async (sealed: boolean) => {
            const card = new CloudLinkComponent(cloud, { run: (fn: () => void) => fn() } as any, data as any, auth as any);
            Object.assign(card, { sealed, isAdmin: true });
            card.ngOnInit();
            await settle();
            return card;
        };
        const card = await pair(true);
        expect(card.savedHfrId).toBe('IN2710000123');
        await card.request();
        expect(cloud.requestPairing).toHaveBeenCalledWith('IN2710000123', 'North Clinic');
        card.ngOnDestroy();
        // Elsewhere the name is the computer's, for the person to give.
        const elsewhere = await pair(false);
        expect([elsewhere.savedHfrId, elsewhere.label]).toEqual(['', '']);
        elsewhere.ngOnDestroy();
    });

    it('walks an admin through request, code and pairing', async () => {
        component.isAdmin = true;
        component.ngOnInit();
        await settle();
        expect(component.status?.state).toBe('unpaired');

        component.hfrId = ' in2710000123 ';
        component.label = ' Reception ';
        await component.request();
        expect(cloud.requestPairing).toHaveBeenCalledWith('IN2710000123', 'Reception');
        expect(component.status?.state).toBe('requested');

        component.code = 'abcd-1234';
        await component.activate();
        expect(cloud.activatePairing).toHaveBeenCalledWith('abcd-1234');
        expect(component.status?.state).toBe('paired');
        expect(component.code).toBe('');
    });

    it('shows the cloud\'s message and keeps the code when pairing fails', async () => {
        cloud.activatePairing.mockRejectedValueOnce(new Error("Error invoking remote method 'cloud:activatePairing': Error: That code is not right. 3 attempt(s) left."));
        component.code = 'ZZZZ-ZZZZ';
        await component.activate();
        expect(component.error).toBe('That code is not right. 3 attempt(s) left.');
        expect(component.code).toBe('ZZZZ-ZZZZ');
        expect(component.busy).toBe(false);
    });

    it('asks for listing details before turning online booking on, and turns it off directly', async () => {
        const checkbox = { checked: true } as HTMLInputElement;
        await component.toggleListing({ target: checkbox } as any);
        expect(component.showListingForm).toBe(true);
        expect(checkbox.checked).toBe(false);
        expect(cloud.enableListing).not.toHaveBeenCalled();

        component.listing = { name: ' Arogya ', city: 'Chennai', specialty: '' };
        await component.enableListing();
        expect(cloud.enableListing).toHaveBeenCalledWith({ name: 'Arogya', city: 'Chennai', specialty: undefined });
        expect(component.showListingForm).toBe(false);

        await component.toggleListing({ target: { checked: false } } as any);
        expect(cloud.disableListing).toHaveBeenCalled();
    });

    it('renders the request step with the key check staff will read back', async () => {
        TestBed.configureTestingModule({ imports: [CloudLinkComponent], providers: [{ provide: CloudService, useValue: cloud }] });
        cloud.getStatus.mockResolvedValue(status({ state: 'requested', hfrId: 'IN2710000123', keyFingerprint: 'ABCD-EFGH', requestExpiresAt: Date.now() }));
        const fixture = TestBed.createComponent(CloudLinkComponent);
        fixture.componentInstance.isAdmin = true;
        fixture.componentInstance.ngOnInit();
        await settle();
        fixture.detectChanges();
        const text = fixture.nativeElement.textContent as string;
        expect(text).toContain('ABCD-EFGH');
        expect(text).toContain('Pairing code');
    });

    it('says whether messages arrive live and checks the mailbox on request', async () => {
        TestBed.configureTestingModule({ imports: [CloudLinkComponent], providers: [{ provide: CloudService, useValue: cloud }] });
        const paired = { state: 'paired' as const, hfrId: 'IN2710000123', label: 'PC', pairedAt: 1 };
        cloud.getStatus.mockResolvedValue(status({ ...paired, mailbox: { doorbell: 'connecting', lastCheckedAt: null } }));
        const fixture = TestBed.createComponent(CloudLinkComponent);
        fixture.componentInstance.ngOnInit();
        await settle();
        fixture.detectChanges();
        expect(fixture.nativeElement.textContent).toContain('every 30 minutes');

        cloud.getStatus.mockResolvedValue(status({ ...paired, mailbox: { doorbell: 'live', lastCheckedAt: Date.now() } }));
        const button = [...fixture.nativeElement.querySelectorAll('button')].find((b: HTMLButtonElement) => b.textContent?.includes('Check now'));
        button.click();
        await vi.waitFor(() => expect(cloud.syncNow).toHaveBeenCalled());
        await fixture.whenStable();
        await vi.waitFor(() => {
            fixture.detectChanges();
            expect(fixture.nativeElement.textContent).toContain('arrive as they are sent');
        });
        expect(fixture.nativeElement.textContent).toContain('Last checked');
    });

    it('tells non-admins they cannot change pairing', async () => {
        TestBed.configureTestingModule({ imports: [CloudLinkComponent], providers: [{ provide: CloudService, useValue: cloud }] });
        const fixture = TestBed.createComponent(CloudLinkComponent);
        fixture.componentInstance.ngOnInit();
        await settle();
        fixture.detectChanges();
        expect(fixture.nativeElement.textContent).toContain('Only an admin can change cloud pairing.');
        expect(fixture.nativeElement.querySelector('#cloud-hfr')).toBeNull();
    });

    it('refreshes when main reports a pairing change, and stops listening on destroy', async () => {
        let changed: (status: CloudStatus) => void = () => undefined;
        const unsubscribe = vi.fn();
        cloud.onPairingChanged.mockImplementation((listener: (status: CloudStatus) => void) => { changed = listener; return unsubscribe; });
        component.ngOnInit();
        await settle();
        cloud.getStatus.mockResolvedValueOnce(status({ state: 'revoked' }));
        changed(status({ state: 'revoked' }));
        await settle();
        expect(component.status?.state).toBe('revoked');
        component.ngOnDestroy();
        expect(unsubscribe).toHaveBeenCalled();
    });

    it('stops asking the clinic computer once the settings are left, even mid-question', async () => {
        vi.useFakeTimers();
        Object.assign(component, { sealed: true });
        let fail: (error: Error) => void = () => undefined;
        cloud.getStatus.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
        const asking = component.refresh();
        component.ngOnDestroy();
        fail(new Error('offline'));
        await asking;
        await vi.advanceTimersByTimeAsync(20_000);
        expect(cloud.getStatus).toHaveBeenCalledTimes(1);
        vi.useRealTimers();
    });

    it('cancels a request, starts over, and shows a failed status read', async () => {
        await component.cancel();
        expect(cloud.cancelPairing).toHaveBeenCalled();
        await component.forget();
        expect(cloud.forgetPairing).toHaveBeenCalled();
        cloud.getStatus.mockRejectedValueOnce(new Error('offline'));
        await component.refresh();
        expect(component.error).toBe('offline');
    });

    it('shows an admin every facility\'s pairing, and nobody else (#215)', async () => {
        const facility = (patch: Partial<FacilityCloudStatus>): FacilityCloudStatus => ({
            facilityId: 1, code: 'MAIN', name: 'Main', state: 'unpaired', hfrId: null, label: null, listingEnabled: false, ...patch
        });
        cloud.listFacilities = vi.fn(async () => [
            facility({ state: 'paired', hfrId: 'IN3310000001', listingEnabled: true }),
            facility({ facilityId: 2, code: 'ANN', name: 'Anna Nagar' })
        ]);
        component.ngOnInit();
        await settle();
        expect(cloud.listFacilities).not.toHaveBeenCalled();
        expect(component.facilities).toEqual([]);

        component.isAdmin = true;
        await component.refresh();
        expect(component.facilities.map((f) => component.stateLabel(f))).toEqual(['Paired, listed for booking', 'Not paired']);
        expect(component.stateLabel(facility({ state: 'requested' }))).toBe('Waiting for code');

        // Pairing refreshes the list; a server without the list shows none.
        await component.activate();
        expect(cloud.listFacilities).toHaveBeenCalledTimes(2);
        cloud.listFacilities.mockRejectedValueOnce(new Error('Unknown method'));
        await component.refresh();
        expect(component.facilities).toEqual([]);
    });

    it('strips the IPC wrapper from main\'s errors', () => {
        expect(messageOf(new Error("Error invoking remote method 'cloud:x': Error: Forbidden"))).toBe('Forbidden');
        expect(messageOf('plain')).toBe('plain');
    });
});
