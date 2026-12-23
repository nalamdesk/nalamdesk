/**
 * @vitest-environment jsdom
 */
import '@angular/compiler';
import { describe, it, expect, vi } from 'vitest';

vi.mock('@angular/core', async () => ({
    ...(await vi.importActual<any>('@angular/core')),
    inject: vi.fn(() => null),
}));

import { QueueComponent } from './queue.component';
import { URGENCY, urgencyOf } from '../shared/urgency';

function queue(role: string, error?: string) {
    const dialog = { open: vi.fn().mockResolvedValue(true) };
    const data = {
        invoke: vi.fn(async (method: string) => {
            if (method === 'getDoctors') return [{ id: 1 }];
            if (error && /Consultation$/.test(method)) throw new Error(error);
            return method === 'getQueue' ? [] : { id: 5 };
        })
    };
    const component = new QueueComponent({ navigate: vi.fn() } as any, data as any, dialog as any, { getUser: () => ({ id: 1, role }) } as any);
    return { component, dialog };
}

const actions = (component: QueueComponent) => {
    const column = component.queueColumnDefs.find((c) => c.headerName === 'Actions') as any;
    const html: string = column.cellRenderer({ data: { id: 1, patient_name: 'P' } });
    return [...html.matchAll(/data-action="(\w+)"/g)].map((m) => m[1]);
};

describe('queue actions by role', () => {
    it.each([
        ['doctor', 'consult', ['consult', 'menu']],
        ['admin', 'consult', ['consult', 'menu']],
        ['front-desk-custom', 'consult', ['consult', 'menu']],
        ['nurse', 'vitals', ['vitals', 'menu']],
        ['receptionist', null, ['menu']],
    ] as const)('%s', (role, primary, grid) => {
        const { component } = queue(role);
        expect(component.primaryAction()).toBe(primary);
        expect(actions(component)).toEqual(grid);
    });

    const item = { id: 1, patient_id: 11, patient_name: 'P' };

    it.each(['Forbidden', 'Unauthorized'])('says who may start when the server answers %s', async (answer) => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const { component, dialog } = queue('custom', answer);
        await component.startConsult(item);
        expect(dialog.open).toHaveBeenCalledWith(expect.objectContaining({ message: 'Only a doctor or an admin can start a consultation.' }));
    });

    it.each([
        [{ ...item, active_encounter_id: 9 }, 'Only the responsible practitioner can access this encounter'],
        [{ ...item, active_encounter_id: 9 }, 'Forbidden'],
        [item, 'Only the responsible practitioner can access this encounter'],
    ])('keeps the in-progress message for someone else\'s consultation', async (entry, answer) => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const { component, dialog } = queue('doctor', answer);
        await component.startConsult(entry);
        expect(dialog.open).toHaveBeenCalledWith(expect.objectContaining({ title: 'Consultation in progress' }));
    });
});

describe('triage colours', () => {
    it.each([['immediate', 'bg-red-'], ['urgent', 'bg-orange-'], ['priority', 'bg-blue-'], ['routine', 'bg-green-']] as const)(
        '%s', (level, colour) => {
            const { component } = queue('doctor');
            expect(component.urgencyBadgeClass(level)).toContain(colour);
            expect(component.urgencyLabel(level)).toBe(URGENCY[level].label);
        });

    it('treats an unknown level as routine, and keeps the words steady and readable', () => {
        expect(urgencyOf('??')).toBe('routine');
        // A pulsing badge drops below 4.5:1 for half of every cycle.
        expect(Object.values(URGENCY).map((u) => u.badge).join(' ')).not.toContain('animate');
    });
});
