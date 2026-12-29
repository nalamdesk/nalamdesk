import { TestBed } from '@angular/core/testing';
import { emptyProfile } from '../../../shared/booking-profile';
import { AuthService } from '../services/auth.service';
import { DataService } from '../services/api.service';
import { CloudService } from '../services/cloud.service';
import { DialogService } from '../shared/services/dialog.service';
import { ToastService } from '../shared/services/toast.service';
import { BookingHoursComponent } from './booking-hours.component';
import { BookingPageComponent } from './booking-page.component';
import { BookingRequestsComponent } from './booking-requests.component';
import { OnlineBookingComponent } from './online-booking.component';

const REQ = { id: 'ABCDEFGHJKMN', patient_name: 'John', phone: '9876543210', status: 'pending', date: '2099-01-01', time: '10:00' };
const CALL = { id: 'ABCDEFGHJKMP', patient_name: 'Lakshmi', phone: '9962055501', status: 'pending', date: null, time: null };

let cloud: any;
let dialog: any;
let requestsChanged: () => void;
let stopListening: ReturnType<typeof vi.fn>;
let role: string;

beforeEach(() => {
    role = 'admin';
    stopListening = vi.fn();
    cloud = {
        syncNow: vi.fn().mockResolvedValue(undefined),
        getAppointmentRequests: vi.fn().mockResolvedValue([REQ]),
        getAppointments: vi.fn().mockResolvedValue([{ time: '09:30', patient_name: 'Priya' }, { time: '11:00', patient_name: 'Gone', status: 'cancelled' }]),
        decide: vi.fn().mockResolvedValue({ success: true }),
        onRequestsChanged: vi.fn((listener: () => void) => { requestsChanged = listener; return stopListening; }),
        onPairingChanged: vi.fn(() => () => undefined),
        getStatus: vi.fn().mockResolvedValue({ state: 'paired', listingEnabled: true }),
        enableListing: vi.fn().mockResolvedValue({ state: 'paired', listingEnabled: true }),
        disableListing: vi.fn().mockResolvedValue({ state: 'paired', listingEnabled: false }),
        getBookingProfile: vi.fn(async () => ({ profile: { ...emptyProfile(), name: 'Arogya', city: 'Chennai', slug: 'arogya' }, siteUrl: 'https://book.example.in' })),
        saveBookingProfile: vi.fn(async (profile: unknown) => ({ profile, listed: true, published: 3 }))
    };
    dialog = { open: vi.fn().mockResolvedValue(true) };
    TestBed.configureTestingModule({
        providers: [
            { provide: CloudService, useValue: cloud },
            { provide: DialogService, useValue: dialog },
            { provide: ToastService, useValue: { success: vi.fn(), warning: vi.fn() } },
            { provide: DataService, useValue: { invoke: vi.fn().mockResolvedValue({ clinic_name: 'Arogya' }) } },
            { provide: AuthService, useValue: { getUser: () => ({ role }) } }
        ]
    });
});

async function render<T>(type: new (...args: any[]) => T) {
    const fixture = TestBed.createComponent(type);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return { fixture, component: fixture.componentInstance, element: fixture.nativeElement as HTMLElement };
}

async function renderRequests() {
    const rendered = await render(BookingRequestsComponent);
    await vi.waitFor(() => expect(rendered.component.requests).toHaveLength(1));
    rendered.fixture.detectChanges();
    return rendered;
}

const button = (element: HTMLElement, name: string) =>
    [...element.querySelectorAll('button, a')].find((b) => b.textContent?.trim() === name) as HTMLButtonElement;

describe('BookingRequestsComponent', () => {
    it('lists what waits beside that day, without cancelled appointments', async () => {
        const { component, fixture } = await render(BookingRequestsComponent);
        await vi.waitFor(() => expect(component.day).toHaveLength(2));
        expect(component.day.map((row) => [row.time, row.name, row.asked])).toEqual([['09:30', 'Priya', false], ['10:00', 'John', true]]);
        fixture.destroy();
        expect(stopListening).toHaveBeenCalled();
    });

    it('says what a new time replaces and who has cancelled', async () => {
        cloud.getAppointmentRequests.mockResolvedValue([
            { ...REQ, replaces: 'OLDOLDOLDOLD' },
            { id: 'OLDOLDOLDOLD', patient_name: 'John', phone: '9876543210', status: 'accepted', date: '2098-12-30', time: '09:00' },
            { id: 'GONEGONEGONE', patient_name: 'Meena', phone: '9000000000', status: 'cancelled', date: '2099-01-02', time: '11:00' }
        ]);
        const { element } = await renderRequests();
        expect(element.textContent).toContain('New time for the visit on');
        expect(element.querySelector('[data-testid="cancelled-bookings"]')?.textContent).toContain('Meena');
        cloud.getAppointmentRequests.mockResolvedValue([REQ]);
    });

    it('still lists saved requests when the cloud refresh fails', async () => {
        const { component } = await render(BookingRequestsComponent);
        cloud.syncNow.mockRejectedValueOnce(new Error('offline'));
        component.requests = [];
        component.isRefreshing = false;
        await component.loadRequests();
        expect(component.requests).toHaveLength(1);
    });

    it('reloads saved requests without asking the cloud when a change is announced', async () => {
        const { component } = await render(BookingRequestsComponent);
        component.isRefreshing = false;
        cloud.syncNow.mockClear();
        cloud.getAppointmentRequests.mockResolvedValueOnce([REQ, CALL]);
        requestsChanged();
        await vi.waitFor(() => expect(component.requests).toHaveLength(2));
        expect(cloud.syncNow).not.toHaveBeenCalled();
    });

    it('confirms the time asked for in one press', async () => {
        const { element } = await renderRequests();
        button(element, 'Confirm').click();
        await vi.waitFor(() => expect(cloud.decide).toHaveBeenCalledWith(REQ.id, 'accepted', { date: '2099-01-01', time: '10:00' }));
        expect(dialog.open).not.toHaveBeenCalled();
    });

    it('confirms another time staff choose', async () => {
        const { component, fixture, element } = await renderRequests();
        button(element, 'Another time').click();
        fixture.detectChanges();
        component.slotFor(REQ.id).time = '11:30';
        await component.accept(component.requests[0]);
        expect(cloud.decide).toHaveBeenCalledWith(REQ.id, 'accepted', { date: '2099-01-01', time: '11:30' });
    });

    it('needs a date and time before confirming a call request', async () => {
        cloud.getAppointmentRequests.mockResolvedValue([CALL]);
        const { component } = await renderRequests();
        await component.accept(component.requests[0]);
        expect(cloud.decide).not.toHaveBeenCalled();
        expect(component.editing).toBe(CALL.id);
        Object.assign(component.slotFor(CALL.id), { date: '2099-01-02', time: '11:30' });
        await component.accept(component.requests[0]);
        expect(cloud.decide).toHaveBeenCalledWith(CALL.id, 'accepted', { date: '2099-01-02', time: '11:30' });
    });

    it('says why the cloud refused a confirmation', async () => {
        cloud.decide.mockRejectedValueOnce(new Error("Error invoking remote method 'cloud:decide': Error: slot_lost: The request expired and the slot was taken by someone else."));
        const { component } = await renderRequests();
        await component.accept(component.requests[0]);
        expect(dialog.open).toHaveBeenLastCalledWith(expect.objectContaining({
            title: 'Confirm failed', message: 'The request expired and the slot was taken by someone else.'
        }));
        expect(component.accepted).toBeNull();
    });

    it('asks before declining', async () => {
        const { component } = await renderRequests();
        dialog.open.mockResolvedValueOnce(false);
        await component.reject(component.requests[0]);
        expect(cloud.decide).not.toHaveBeenCalled();
        await component.reject(component.requests[0]);
        expect(cloud.decide).toHaveBeenCalledWith(REQ.id, 'declined');
    });
});

describe('OnlineBookingComponent', () => {
    it('gives an admin the three tabs and the switch', async () => {
        const { element } = await render(OnlineBookingComponent);
        expect([...element.querySelectorAll('[role="tab"]')].map((t) => t.textContent?.trim().replace(/\d+$/, '').trim()))
            .toEqual(['Requests', 'Hours', 'Booking page']);
        expect(element.querySelector('[role="switch"]')).toBeTruthy();
    });

    it('shows other staff only the requests', async () => {
        role = 'receptionist';
        const { element } = await render(OnlineBookingComponent);
        expect(element.querySelector('[role="tab"]')).toBeNull();
        expect(element.querySelector('[role="switch"]')).toBeNull();
        expect(element.querySelector('app-booking-requests')).toBeTruthy();
    });

    it('stops taking requests only after asking', async () => {
        const { component } = await render(OnlineBookingComponent);
        dialog.open.mockResolvedValueOnce(false);
        await component.toggleListing(new Event('click'));
        expect(cloud.disableListing).not.toHaveBeenCalled();
        await component.toggleListing(new Event('click'));
        expect(cloud.disableListing).toHaveBeenCalled();
        expect(component.listed).toBe(false);
    });
});

describe('BookingHoursComponent', () => {
    it('gives a day the hours of the open day before it, and saves them', async () => {
        const { component } = await render(BookingHoursComponent);
        component.toggleDay(0);
        component.profile!.hours[0] = [['10:00', '12:00']];
        component.toggleDay(1);
        expect(component.profile!.hours[1]).toEqual([['10:00', '12:00']]);
        await component.save();
        expect(cloud.saveBookingProfile).toHaveBeenCalledWith(expect.objectContaining({ hours: expect.arrayContaining([[['10:00', '12:00']]]) }));
    });

    it('does not save hours that end before they start', async () => {
        const { component } = await render(BookingHoursComponent);
        component.profile!.hours[0] = [['12:00', '10:00']];
        await component.save();
        expect(cloud.saveBookingProfile).not.toHaveBeenCalled();
    });
});

describe('BookingPageComponent', () => {
    it('shows the clinic’s link and a poster for it', async () => {
        const { component, fixture, element } = await render(BookingPageComponent);
        await vi.waitFor(() => expect(component.qr).toContain('data:image/png'));
        fixture.detectChanges();
        expect(element.querySelector('[data-testid="booking-link"]')?.textContent).toBe('book.example.in/arogya');
    });

    it('offers the districts of the chosen state, and will not save a state alone', async () => {
        const { component } = await render(BookingPageComponent);
        await vi.waitFor(() => expect(component.places.length).toBeGreaterThan(30));
        await vi.waitFor(() => expect(component.profile).toBeTruthy());
        component.profile!.city = 'Chennai';
        component.chooseState(33);
        expect(component.districts.map(([, name]) => name)).toContain('Coimbatore');
        await component.save();
        expect(cloud.saveBookingProfile).not.toHaveBeenCalled();
        component.chooseDistrict(569);
        expect(component.taluks.length).toBeGreaterThan(0);
        await component.save();
        expect(cloud.saveBookingProfile).toHaveBeenCalledWith(expect.objectContaining({ state: 33, district: 569, taluk: 0 }));
    });
});
