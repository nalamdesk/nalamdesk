import { describe, expect, it, vi } from 'vitest';
import { LabResultsPanelComponent } from './lab-results-panel.component';

const zone = { run: (fn: () => any) => fn() } as any;
const make = (invoke: any, role = 'doctor') => {
    const c = new LabResultsPanelComponent({ invoke } as any, zone, { error: vi.fn() } as any);
    c.patientId = 1;
    c.role = role;
    return c;
};

describe('LabResultsPanelComponent', () => {
    it('prefills catalog analytes and ranges, flags live, and saves values', async () => {
        const invoke = vi.fn(async (method: string) => (method === 'getLabOrders' ? [] : {}));
        const c = make(invoke);
        c.startEntry({ id: 5, test_code: 'LIPID', test_name: 'Lipid profile', results: [] });
        expect(c.draft.map((d) => d.code)).toEqual(['TC', 'TG', 'HDL', 'LDL']);
        c.draft[0].value = '240';
        c.draft[2].value = '32';
        expect(c.draftFlag(c.draft[0])).toBe('H');
        expect(c.draftFlag(c.draft[2])).toBe('L');
        await c.save({ id: 5 });
        const [, payload] = invoke.mock.calls.find((call: any[]) => call[0] === 'saveLabResults')!;
        expect(payload.orderId).toBe(5);
        expect(payload.values[0]).toMatchObject({ analyte_code: 'TC', value: '240', ref_high: 200 });
        expect(c.editingId).toBeNull();
    });

    it('flags a result typed with digit grouping', () => {
        const c = make(vi.fn());
        c.startEntry({ id: 5, test_code: 'CBC', test_name: 'CBC', results: [] });
        const tlc = c.draft.find((d) => d.code === 'TLC')!;
        tlc.value = '15,000';
        expect(c.draftFlag(tlc)).toBe('H');
    });

    it('drops the last patient\'s list and half-typed entry', async () => {
        const c = make(vi.fn(async () => []));
        c.ngOnChanges();
        c.orders = [{ id: 1 }];
        c.startEntry({ id: 1, test_code: 'CBC', test_name: 'CBC', results: [] });
        c.patientId = 2;
        c.ngOnChanges();
        expect(c.orders).toEqual([]);
        expect(c.editingId).toBeNull();
    });

    it('shows the trend against the previous result and gates actions by role', () => {
        const c = make(vi.fn(), 'receptionist');
        // The older result was corrected after the newer one was entered.
        c.orders = [
            { id: 1, visit_date: '2026-10-02 05:00:00', results: [{ id: 1, analyte_code: 'HBA1C', value_num: 8.4, recorded_at: '2026-12-01 05:00:00' }] },
            { id: 2, visit_date: '2026-11-20 05:00:00', results: [{ id: 2, analyte_code: 'HBA1C', value_num: 7.1, recorded_at: '2026-11-20 05:00:00' }] }
        ];
        expect(c.trend(c.orders[1].results[0], c.orders[1])).toMatch(/^↓ was 8.4 on /);
        expect(c.trend(c.orders[0].results[0], c.orders[0])).toBe('');
        expect(c.canRecord).toBe(false);
        expect(make(vi.fn(), 'nurse').canRecord).toBe(true);
        expect(make(vi.fn(), 'nurse').canCancel).toBe(false);
    });

    it('marks results entered in error only with a reason', async () => {
        const invoke = vi.fn(async () => []);
        const c = make(invoke);
        c.erroring = { id: 5, test_name: 'CBC' };
        await c.onErrorDecided(null);
        expect(invoke).not.toHaveBeenCalled();
        c.erroring = { id: 5, test_name: 'CBC' };
        await c.onErrorDecided(' Wrong patient ');
        expect(invoke).toHaveBeenCalledWith('markLabResultsEnteredInError', { orderId: 5, reason: 'Wrong patient' });
        expect(c.erroring).toBeNull();
    });
});
