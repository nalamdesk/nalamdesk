/**
 * @vitest-environment jsdom
 */
import '@angular/compiler';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { FormBuilder } from '@angular/forms';
import { of } from 'rxjs';

vi.mock('@angular/core', async () => ({
    ...(await vi.importActual<any>('@angular/core')),
    inject: vi.fn(() => null),
}));

import { VisitComponent } from './visit.component';
import { draftSnapshot } from './visit-draft';
import { UnsavedWorkService } from '../../shared/services/unsaved-work.service';

describe('draftSnapshot', () => {
    const line = { medicine: 'Paracetamol', dosage: '500mg', frequency: '1-0-1' };

    it('ignores blank rows and the worked-out quantity', () => {
        expect(draftSnapshot({ prescription: [{ medicine: '', dosage: '', duration: '3 days' }] })).toBe(draftSnapshot({ prescription: [] }));
        expect(draftSnapshot({ prescription: [{ ...line, quantity: 6, quantity_derived: true }] })).toBe(draftSnapshot({ prescription: [line] }));
    });

    it.each([
        { symptoms: 'fever' },
        { examination_notes: 'clear' },
        { diagnosis: 'Flu' },
        { follow_up_date: '2027-01-01' },
        { investigations: [{ code: 'CBC' }] },
        { prescription: [line] },
    ])('notices %o', (change) => {
        expect(draftSnapshot(change)).not.toBe(draftSnapshot({}));
    });
});

describe('VisitComponent unsaved changes', () => {
    let invoke: ReturnType<typeof vi.fn>;
    let user: any;
    let visitVitals: any;
    let component: VisitComponent;
    let saves: number;

    beforeEach(async () => {
        saves = 0;
        visitVitals = { id: 5, pulse: 80 };
        user = { id: 2, role: 'doctor' };
        invoke = vi.fn(async (method: string) => {
            if (method === 'getVisits' || method === 'getQueue') return [];
            if (method === 'getPatientById') return { id: 1, name: 'Asha' };
            if (method === 'getVitals') return { pulse: 80, effective_time: '2026-10-01T05:00:00Z' };
            if (method === 'getEncounterVitals') return visitVitals;
            if (method === 'getPatientSafetyContext') return { has_active_allergies: true, active_allergies: [{ substance: 'penicillin' }] };
            if (method === 'getActiveConsultation') return { id: 7 };
            if (method === 'resumeConsultation') return { id: 7 };
            if (method === 'saveConsultationProgress') { saves += 1; return { id: 7 }; }
            return null;
        });
        const router: any = { navigate: vi.fn(), getCurrentNavigation: () => null };
        component = new VisitComponent(
            { params: of({ id: 1 }), queryParams: of({}) } as any, router, new FormBuilder(),
            { run: (fn: any) => fn() } as any, {} as any, { invoke } as any, { getUser: () => user } as any
        );
        component.patientId = 1;
        await component.loadData();
    });

    const type = (symptoms: string) => component.visitForm.patchValue({ symptoms });

    it('does not count the vitals prefill as the doctor\'s change', async () => {
        expect(component.visitForm.value.examination_notes).toContain('Pulse');
        expect(component.hasUnsavedChanges).toBe(false);
        expect(component.saveStatus).toBeNull();
        await expect(component.confirmLeave()).resolves.toBe(true);
    });

    it('never writes an earlier visit\'s vitals into today\'s notes', async () => {
        visitVitals = null;
        component.visitForm.patchValue({ examination_notes: '' });
        await component.loadData();
        expect(component.visitForm.value.examination_notes).toBe('');
        // They stay on screen for reference, but cannot be amended as today's.
        expect(component.patientVitals.pulse).toBe(80);
        expect(component.visitVitals).toBeNull();
    });

    it('shows and amends a past visit\'s own vitals, not the latest ones', () => {
        component.isConsulting = false;
        component.encounterId = null;
        component.editVisit({ id: 3, prescription: [], vitals: { id: 9, pulse: 70 } });
        expect(component.visitVitals).toEqual({ id: 9, pulse: 70 });
        component.resetForm();
        component.editVisit({ id: 4, prescription: [], vitals: null });
        expect(component.patientVitals).toBeNull();
        component.resetForm();
        expect(component.visitVitals).toBeNull();
        expect(component.patientVitals.pulse).toBe(80);
    });

    it('stays, keeping the text', async () => {
        type('fever');
        expect(component.saveStatus).toBe('unsaved');
        const answer = component.confirmLeave();
        expect(component.leavePrompt?.canSave).toBe(true);
        await component.decideLeave('stay');
        await expect(answer).resolves.toBe(false);
        expect(component.visitForm.value.symptoms).toBe('fever');
        expect(component.hasUnsavedChanges).toBe(true);
    });

    it('leaves without saving', async () => {
        type('fever');
        const answer = component.confirmLeave();
        await component.decideLeave('discard');
        await expect(answer).resolves.toBe(true);
        expect(saves).toBe(0);
    });

    it('saves and leaves', async () => {
        type('fever');
        const answer = component.confirmLeave();
        await component.decideLeave('save');
        await expect(answer).resolves.toBe(true);
        expect(saves).toBe(1);
        expect(component.saveStatus).toBe('saved');
    });

    it('stays and says so when the save fails', async () => {
        invoke.mockImplementation(async () => { throw new Error('SERVER_UNREACHABLE'); });
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        type('fever');
        const answer = component.confirmLeave();
        await component.decideLeave('save');
        await expect(answer).resolves.toBe(false);
        expect(component.saveStatus).toBe('failed');
        expect(component.visitForm.value.symptoms).toBe('fever');
    });

    it.each([['confirm', true, 1], ['cancel', false, 0]] as const)(
        'waits for the allergy alert during save and leave: %s', async (action, leaves, count) => {
            component.updatePrescription([{ medicine: 'Penicillin V', dosage: '250mg' }]);
            const answer = component.confirmLeave();
            const deciding = component.decideLeave('save');
            await vi.waitFor(() => expect(component.showAllergyOverrideModal).toBe(true));
            if (action === 'confirm') {
                component.overrideReasonInput = 'tolerated before';
                component.confirmAllergyOverride();
            } else {
                component.cancelAllergyOverride();
            }
            await deciding;
            await expect(answer).resolves.toBe(leaves);
            expect(saves).toBe(count);
        });

    it('offers no save once the session has ended, and warns on reload', async () => {
        type('fever');
        user = null;
        void component.confirmLeave();
        expect(component.leavePrompt?.canSave).toBe(false);
        const event = { preventDefault: vi.fn() } as any;
        component.warnBeforeUnload(event);
        expect(event.preventDefault).toHaveBeenCalled();
    });

    it('is asked by screens outside the router', async () => {
        const service = new UnsavedWorkService();
        await expect(service.confirmLeave()).resolves.toBe(true);
        const unregister = service.register(() => Promise.resolve(false));
        await expect(service.confirmLeave()).resolves.toBe(false);
        unregister();
        await expect(service.confirmLeave()).resolves.toBe(true);
    });
});
