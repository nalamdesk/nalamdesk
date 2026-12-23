/**
 * @vitest-environment jsdom
 */
import '@angular/compiler';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed, ComponentFixture } from '@angular/core/testing';
import { NgZone } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { BehaviorSubject, of } from 'rxjs';
import { VisitComponent } from './visit.component';
import { DataService } from '../../services/api.service';
import { AuthService } from '../../services/auth.service';
import { PdfService } from '../../services/pdf.service';

/**
 * The real visit screen with its real prescription and search fields: what
 * the doctor sees is what is checked here.
 */
const PATIENT_ONE = { id: 1, name: 'Meena Test', age: 40, gender: 'Female' };
const PATIENT_TWO = { id: 2, name: 'Ravi Test', age: 52, gender: 'Male' };
const AZITHRO = { medicine: 'Azithromycin', form: 'Tab', dosage: '500mg', route: 'Oral', frequency: '1-0-0', duration: '3 days', instruction: 'After Food' };
const CETIRIZINE = { ...AZITHRO, medicine: 'Cetirizine', dosage: '10mg' };

describe('VisitComponent: medicines and finished visits', () => {
    let fixture: ComponentFixture<VisitComponent>;
    let component: VisitComponent;
    let calls: Array<{ method: string; args: any }>;
    let role: string;
    let visits: any[];
    let orders: any[];
    let presets: any[];
    let params: BehaviorSubject<any>;
    let query: BehaviorSubject<any>;

    const el = () => fixture.nativeElement as HTMLElement;
    const settle = async () => {
        for (let i = 0; i < 4; i++) {
            await fixture.whenStable();
            await new Promise((r) => setTimeout(r));
            fixture.detectChanges();
        }
    };
    const button = (text: string) => Array.from(el().querySelectorAll('button'))
        .find((b) => b.textContent!.trim() === text) as HTMLButtonElement | undefined;
    const medicines = () => Array.from(el().querySelectorAll<HTMLInputElement>('[data-testid^="rx-medicine-"]')).map((i) => i.value);
    const byTestId = (id: string) => el().querySelector(`[data-testid="${id}"]`) as HTMLElement | null;

    function invoke(method: string, args: any): Promise<any> {
        calls.push({ method, args });
        const patientId = params.value.id;
        switch (method) {
            case 'getVisits': return Promise.resolve(visits);
            case 'getPatientById': return Promise.resolve(patientId === 2 ? PATIENT_TWO : PATIENT_ONE);
            case 'getVisitPrescriptions': return Promise.resolve(orders);
            case 'cancelPrescription': return Promise.resolve([{ ...orders[0], status: 'cancelled' }]);
            case 'getConditionMedPresets': return Promise.resolve(presets);
            case 'getPatientSafetyContext': return Promise.resolve({ has_active_allergies: false, active_allergies: [] });
            case 'getQueue': return Promise.resolve([]);
            default: return Promise.resolve(null);
        }
    }

    async function open(view: boolean) {
        query = new BehaviorSubject<any>(view ? { visitId: 42, mode: 'view' } : {});
        TestBed.resetTestingModule();
        await TestBed.configureTestingModule({
            imports: [VisitComponent],
            providers: [
                { provide: ActivatedRoute, useValue: { params, queryParams: query, snapshot: { queryParams: {} } } },
                { provide: Router, useValue: { navigate: vi.fn(), getCurrentNavigation: () => null, events: of() } },
                { provide: DataService, useValue: { invoke } },
                { provide: AuthService, useValue: { getUser: () => ({ id: 9, role, name: 'Dr Test' }) } },
                { provide: PdfService, useValue: {} }
            ]
        }).compileComponents();
        fixture = TestBed.createComponent(VisitComponent);
        component = fixture.componentInstance;
        fixture.detectChanges();
        await settle();
    }

    /** A past visit open for editing, the way the history list opens it. */
    async function edit(visit: any) {
        await open(false);
        TestBed.inject(NgZone).run(() => component.editVisit(visit));
        await settle();
    }

    beforeEach(() => {
        delete (window as any).electron;
        calls = [];
        role = 'doctor';
        params = new BehaviorSubject<any>({ id: 1 });
        presets = [CETIRIZINE];
        visits = [{ id: 42, status: 'finished', diagnosis: 'Fever', prescription: [AZITHRO], date: '2026-12-01' }];
        orders = [{ rx_number: 'RX-1', version: 1, status: 'active', items: [AZITHRO], requester: { name: 'Dr Test' } }];
    });

    it('opens Cancel prescription without a receipt and the order then shows Cancelled', async () => {
        await open(true);
        button('Cancel prescription')!.click();
        await settle();
        const reason = el().querySelector('app-reason-dialog input') as HTMLInputElement;
        reason.value = 'Wrong patient';
        reason.dispatchEvent(new Event('input'));
        await settle();
        (el().querySelector('app-reason-dialog button.bg-blue-600') as HTMLButtonElement).click();
        await settle();
        expect(calls.find((c) => c.method === 'cancelPrescription')!.args).toEqual({ visitId: 42, reason: 'Wrong patient' });
        expect(byTestId('rx-orders')!.textContent).toContain('Cancelled');
        expect(medicines()).toEqual(['']);
    });

    it('lets a doctor correct a finished visit, asking why the prescription changes', async () => {
        await open(true);
        byTestId('correct-visit')!.click();
        await settle();
        expect(component.editingVisitId).toBe(42);
        const dose = el().querySelector('input[aria-label="Dosage"]') as HTMLInputElement;
        dose.value = '250mg';
        dose.dispatchEvent(new Event('input'));
        await settle();
        button('Update Record')!.click();
        await settle();
        expect(el().querySelector('app-reason-dialog h2')!.textContent).toContain('Change a finished prescription');
        expect(calls.some((c) => c.method === 'saveVisit')).toBe(false);

        const reason = el().querySelector('app-reason-dialog input') as HTMLInputElement;
        reason.value = 'Dose was wrong';
        reason.dispatchEvent(new Event('input'));
        await settle();
        (el().querySelector('app-reason-dialog button.bg-blue-600') as HTMLButtonElement).click();
        await settle();
        expect(calls.find((c) => c.method === 'saveVisit')!.args).toMatchObject({ id: 42, prescription_change_reason: 'Dose was wrong' });
        // Back to viewing the visit that was corrected.
        expect(component.isViewMode).toBe(true);
        expect(component.viewedVisit!.id).toBe(42);
    });

    it('offers no correction to a nurse or a receptionist', async () => {
        for (const who of ['nurse', 'receptionist']) {
            role = who;
            await open(true);
            expect(byTestId('correct-visit'), who).toBeNull();
        }
    });

    it('asks before Copy to Current touches typed medicines', async () => {
        const older = { id: 41, status: 'finished', diagnosis: 'Cold', prescription: [] };
        await edit(older);
        component.history = [{ id: 40, diagnosis: 'Fever', prescription: [AZITHRO] } as any];
        component.updatePrescription([CETIRIZINE]);
        await settle();

        const copy = async (answer: string) => {
            const before = medicines();
            TestBed.inject(NgZone).run(() => component.copyLastVisit());
            await settle();
            expect(byTestId('rx-choice')).not.toBeNull();
            expect(medicines()).toEqual(before);
            button(answer)!.click();
            await settle();
            expect(byTestId('rx-choice')).toBeNull();
        };
        await copy('Keep mine');
        expect(medicines()).toEqual(['Cetirizine']);
        await copy('Add to mine');
        expect(medicines()).toEqual(['Cetirizine', 'Azithromycin']);
        expect(component.visitForm.value.prescription.map((l: any) => l.medicine)).toEqual(['Cetirizine', 'Azithromycin']);
        await copy('Replace mine');
        expect(medicines()).toEqual(['Azithromycin']);
    });

    it('fills in directly when nothing is typed, and never edits the history rows', async () => {
        await edit({ id: 41, status: 'finished', diagnosis: 'Cold', prescription: [] });
        component.history = [{ id: 40, diagnosis: 'Fever', prescription: [AZITHRO] } as any];
        TestBed.inject(NgZone).run(() => component.copyLastVisit());
        await settle();
        expect(byTestId('rx-choice')).toBeNull();
        expect(medicines()).toEqual(['Azithromycin']);
        const form = el().querySelector('select[aria-label="Dosage form"]') as HTMLSelectElement;
        form.value = 'Syr';
        form.dispatchEvent(new Event('change'));
        await settle();
        expect(component.history[0].prescription[0]).toMatchObject({ form: 'Tab' });
    });

    it('asks before a condition preset replaces typed medicines', async () => {
        await edit({ id: 41, status: 'finished', diagnosis: 'Cold', prescription: [AZITHRO] });
        await component.onConditionPicked({ id: 3, name: 'Allergic rhinitis' });
        await settle();
        expect(medicines()).toEqual(['Azithromycin']);
        button('Add to mine')!.click();
        await settle();
        expect(medicines()).toEqual(['Azithromycin', 'Cetirizine']);
    });

    it("shows none of the previous patient's medicines, question or suggestions after the patient changes", async () => {
        await edit({ id: 41, status: 'finished', diagnosis: 'Cold', prescription: [AZITHRO], investigations: [{ code: 'x', name: 'Test X' }] });
        component.history = [{ id: 40, diagnosis: 'Fever', prescription: [CETIRIZINE] } as any];
        TestBed.inject(NgZone).run(() => component.copyLastVisit());
        (el().querySelector('[data-testid="diagnosis-input"]') as HTMLInputElement).dispatchEvent(new Event('focus'));
        await settle();
        expect(byTestId('rx-choice')).not.toBeNull();

        visits = [];
        orders = [];
        TestBed.inject(NgZone).run(() => params.next({ id: 2 }));
        await settle();
        expect(el().textContent).toContain('Ravi Test');
        expect(byTestId('rx-choice')).toBeNull();
        expect(byTestId('investigations')).toBeNull();
        expect(el().textContent).not.toContain('No matching catalog entries');
        expect(medicines()).toEqual(['']);
        expect(component.editingVisitId).toBeNull();
    });

    it('loads every field of the past visit being edited, not the one shown before', async () => {
        await edit({ id: 41, status: 'finished', diagnosis: 'Cold', prescription: [], follow_up_date: '2027-01-05', allergy_override_reason: 'Tolerated before' });
        TestBed.inject(NgZone).run(() => component.editVisit({ id: 39, diagnosis: 'Cough', prescription: [AZITHRO] }));
        await settle();
        expect(component.visitForm.value.follow_up_date).toBe('');
        expect(component.visitForm.value.allergy_override_reason).toBe('');
        expect(component.visitForm.value.investigations).toEqual([]);
    });

    it('asks again about an allergy when a stored prescription with a reason is changed', async () => {
        await edit({ id: 41, status: 'finished', diagnosis: 'Cold', prescription: [AZITHRO], allergy_override_reason: 'Tolerated before' });
        component.patientSafetyContext = { has_active_allergies: true, active_allergies: [{ substance: 'Cetirizine' }] };
        component.updatePrescription([AZITHRO, CETIRIZINE]);
        expect(component.visitForm.value.allergy_override_reason).toBe('');
        await component.saveVisit();
        expect(component.showAllergyOverrideModal).toBe(true);
    });
});
