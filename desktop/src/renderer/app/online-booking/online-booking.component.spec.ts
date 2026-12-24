import { ComponentFixture, TestBed } from '@angular/core/testing';
import { OnlineBookingComponent } from './online-booking.component';
import { CloudService } from '../services/cloud.service';
import { PatientService } from '../services/patient.service';
import { DialogService } from '../shared/services/dialog.service';
import { of } from 'rxjs';

describe('OnlineBookingComponent', () => {
    let component: OnlineBookingComponent;
    let fixture: ComponentFixture<OnlineBookingComponent>;
    let mockCloudService: any;
    let mockPatientService: any;
    let requestsChanged: () => void;
    let stopListening: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        stopListening = vi.fn();
        mockCloudService = {
            getPublishedSlots: vi.fn().mockReturnValue(Promise.resolve([])),
            publishSlots: vi.fn().mockReturnValue(Promise.resolve()),
            syncNow: vi.fn().mockReturnValue(Promise.resolve()),
            getAppointmentRequests: vi.fn().mockReturnValue(Promise.resolve([
                { id: 1, patient_name: 'John', status: 'pending', date: '2025-01-01', time: '10:00' }
            ])),
            decide: vi.fn().mockReturnValue(Promise.resolve({ success: true })),
            saveAppointment: vi.fn().mockReturnValue(Promise.resolve()),
            onRequestsChanged: vi.fn((listener: () => void) => { requestsChanged = listener; return stopListening; })
        };

        mockPatientService = {
            getPatients: vi.fn().mockReturnValue(Promise.resolve([])),
            savePatient: vi.fn().mockReturnValue(Promise.resolve({ lastInsertRowid: 100 }))
        };

        TestBed.configureTestingModule({
            imports: [OnlineBookingComponent],
            providers: [
                { provide: CloudService, useValue: mockCloudService },
                { provide: PatientService, useValue: mockPatientService }
            ]
        });

        fixture = TestBed.createComponent(OnlineBookingComponent);
        component = fixture.componentInstance;
        fixture.detectChanges();
    });

    it('should create and load requests', async () => {
        await fixture.whenStable();
        expect(component).toBeTruthy();
        expect(mockCloudService.getAppointmentRequests).toHaveBeenCalled();
        expect(component.requests.length).toBe(1);
    });

    it('still lists saved requests when the cloud refresh fails', async () => {
        await fixture.whenStable();
        mockCloudService.syncNow.mockReturnValueOnce(Promise.reject(new Error('offline')));
        component.requests = [];
        component.isRefreshing = false;
        await component.loadRequests();
        expect(component.requests.length).toBe(1);
    });

    it('reloads saved requests without asking the cloud when a change is announced', async () => {
        await fixture.whenStable();
        component.isRefreshing = false;
        mockCloudService.syncNow.mockClear();
        mockCloudService.getAppointmentRequests.mockClear();
        mockCloudService.getAppointmentRequests.mockReturnValueOnce(Promise.resolve([
            { id: 1, status: 'pending' }, { id: 2, status: 'pending' }
        ]));
        requestsChanged();
        await vi.waitFor(() => expect(component.requests.length).toBe(2));
        expect(mockCloudService.syncNow).not.toHaveBeenCalled();
        fixture.destroy();
        expect(stopListening).toHaveBeenCalled();
    });

    it('reloads once a refresh in progress ends when a change arrives mid-refresh', async () => {
        vi.useFakeTimers();
        try {
            component.isRefreshing = true;
            mockCloudService.getAppointmentRequests.mockClear();
            await component.loadRequests({ sync: false });
            expect(mockCloudService.getAppointmentRequests).not.toHaveBeenCalled();
            component.isRefreshing = false;
            await component.loadRequests({ sync: false });
            await vi.advanceTimersByTimeAsync(600);
            expect(mockCloudService.getAppointmentRequests).toHaveBeenCalledTimes(2);
        } finally {
            vi.useRealTimers();
        }
    });

    it('should toggle time slots', () => {
        const time = '10:00';
        component.toggleTime(time);
        expect(component.selectedSlots.has(time)).toBe(true);
        component.toggleTime(time);
        expect(component.selectedSlots.has(time)).toBe(false);
    });

    // ...

    it('accepts through main, which books the appointment with the decision', async () => {
        const dialogService = TestBed.inject(DialogService);
        vi.spyOn(dialogService, 'open').mockResolvedValue(true);
        component.requests = [{ id: 1, patient_name: 'John', status: 'pending', date: '2025-01-01', time: '10:00' }];

        await component.accept(component.requests[0]);

        expect(mockCloudService.decide).toHaveBeenCalledWith(1, 'accepted', { date: '2025-01-01', time: '10:00' });
        // No separate renderer write that a crash could cut off.
        expect(mockCloudService.saveAppointment).not.toHaveBeenCalled();
        expect(mockPatientService.savePatient).not.toHaveBeenCalled();
    });

    it('does not create an appointment when the cloud refuses the acceptance', async () => {
        const dialogService = TestBed.inject(DialogService);
        const open = vi.spyOn(dialogService, 'open').mockResolvedValue(true);
        mockCloudService.decide.mockRejectedValueOnce(new Error("Error invoking remote method 'cloud:decide': Error: slot_lost: The request expired and the slot was taken by someone else."));
        const req = { id: 'ABCDEFGHJKMN', patient_name: 'John', status: 'pending', date: '2025-01-01', time: '10:00' };

        await component.accept(req);

        expect(mockCloudService.saveAppointment).not.toHaveBeenCalled();
        expect(open).toHaveBeenLastCalledWith(expect.objectContaining({
            title: 'Accept failed', message: 'The request expired and the slot was taken by someone else.'
        }));
    });

    it('asks for a date and time before accepting a callback request', async () => {
        const dialogService = TestBed.inject(DialogService);
        const open = vi.spyOn(dialogService, 'open').mockResolvedValue(true);
        const req = { id: 'ABCDEFGHJKMN', patient_name: 'John', phone: '9876543210', status: 'pending', date: null, time: null };

        await component.accept(req);
        expect(mockCloudService.decide).not.toHaveBeenCalled();
        expect(open).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'Pick a date and time' }));

        component.callbackSlot(req.id).date = '2025-01-02';
        component.callbackSlot(req.id).time = '11:30';
        await component.accept(req);
        expect(mockCloudService.decide).toHaveBeenCalledWith('ABCDEFGHJKMN', 'accepted', { date: '2025-01-02', time: '11:30' });
    });

    it('declines through the cloud', async () => {
        const dialogService = TestBed.inject(DialogService);
        vi.spyOn(dialogService, 'open').mockResolvedValue(true);
        await component.reject({ id: 'ABCDEFGHJKMN', patient_name: 'John', date: '2025-01-01', time: '10:00' });
        expect(mockCloudService.decide).toHaveBeenCalledWith('ABCDEFGHJKMN', 'declined');
    });

    it('offers zero-padded half-hour slots the booking API accepts', () => {
        expect(component.timeSlots[0]).toBe('09:00');
        expect(component.timeSlots).toContain('19:30');
    });

    it('should skip accept when the dialog is cancelled', async () => {
        const dialogService = TestBed.inject(DialogService);
        vi.spyOn(dialogService, 'open').mockResolvedValue(false);
        component.requests = [{ id: 1, patient_name: 'John', status: 'pending', date: '2025-01-01', time: '10:00' }];

        await component.accept(component.requests[0]);

        expect(mockCloudService.saveAppointment).not.toHaveBeenCalled();
        expect(mockCloudService.decide).not.toHaveBeenCalled();
    });
    it('flags the page as not set up when this computer is not paired', async () => {
        mockCloudService.getStatus = vi.fn(async () => ({ state: 'unpaired', configured: false, listingEnabled: false }));
        await component.loadCloudPairing();
        expect(component.cloudPaired).toBe(false);

        mockCloudService.getStatus = vi.fn(async () => ({ state: 'paired', configured: true, listingEnabled: true }));
        await component.loadCloudPairing();
        expect(component.cloudPaired).toBe(true);

        mockCloudService.getStatus = vi.fn(async () => { throw new Error('offline'); });
        await component.loadCloudPairing();
        expect(component.cloudPaired).toBeNull();
    });

    it('offers a WhatsApp confirmation after accepting a request with a usable phone', async () => {
        await fixture.whenStable();
        (component as any).dialogService = { open: vi.fn().mockResolvedValue(true) };
        (component as any).toastService = { success: vi.fn() };
        component.clinicName = 'Asha Clinic';
        await component.accept({ id: 9, patient_name: 'John', phone: '98765 43210', date: '2999-01-01', time: '10:00' });
        fixture.detectChanges();
        const link = fixture.nativeElement.querySelector('[data-testid="accepted-booking"] [data-testid="whatsapp-send"]');
        expect(link.getAttribute('href')).toContain('https://wa.me/919876543210?text=');
        expect(decodeURIComponent(link.getAttribute('href'))).toContain('Asha Clinic');
        expect(decodeURIComponent(link.getAttribute('href'))).not.toContain('John');
    });
});
