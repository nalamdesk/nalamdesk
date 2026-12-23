import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PaymentsComponent } from './payments.component';
import { localDay } from '../shared/components/billing/billing-state';

const zone = { run: (fn: () => any) => fn() } as any;

const invoice = (id: number, over: any = {}) => ({
    id, number: `INV-10000${id}`, status: 'unpaid', total: 300, items: [], payments: [],
    balance: { total: 300, paid: 0, due: 300 }, ...over
});

describe('PaymentsComponent', () => {
    let invoke: ReturnType<typeof vi.fn>;
    let dialog: { open: ReturnType<typeof vi.fn> };
    let page: PaymentsComponent;
    const paid = invoice(2, { status: 'paid', balance: { total: 300, paid: 300, due: 0 },
        payments: [{ id: 5, kind: 'payment', amount: 300 }] });
    const visits = [
        { visit_id: 1, patient_name: 'Asha', suggested_fee: 300, fee_charged: false, invoices: [] },
        { visit_id: 2, patient_name: 'Bala', suggested_fee: 300, fee_charged: true, invoices: [paid] },
        { visit_id: 3, patient_name: 'Chitra', suggested_fee: 0, fee_charged: false, invoices: [] }
    ];

    beforeEach(async () => {
        invoke = vi.fn(async (method: string, input: any) => {
            if (method === 'getBillingVisits') return input.visitId ? visits.filter((v) => v.visit_id === input.visitId) : visits;
            if (method === 'getDailyClose') return { date: input, collected: 300, byMethod: [], invoices: [], review: [] };
            return { clinic_name: 'Fee Clinic' };
        });
        dialog = { open: vi.fn(async () => true) };
        page = new PaymentsComponent({ invoke } as any, zone, dialog as any);
        await page.reload();
    });

    const names = () => page.visibleRows.map((row) => row.visit.patient_name);

    it('lists who still owes, who has paid and everyone, for today', () => {
        expect(invoke).toHaveBeenCalledWith('getBillingVisits', { date: localDay() });
        expect(invoke).toHaveBeenCalledWith('getDailyClose', localDay());
        expect([page.count('collect'), page.count('paid'), page.count('all')]).toEqual([1, 1, 3]);
        expect(names()).toEqual(['Asha']);
        page.tab = 'paid';
        expect(names()).toEqual(['Bala']);
    });

    it('finds a patient or an invoice number whichever tab is open', () => {
        page.search = 'inv-100002';
        expect(names()).toEqual(['Bala']);
        page.search = 'chit';
        expect(names()).toEqual(['Chitra']);
        page.search = 'nobody';
        expect(page.emptyText).toContain('matches');
    });

    it('closes the open visit when the day changes', async () => {
        page.select(page.visibleRows[0]);
        expect(page.selectedId).toBe(1);
        page.setDay('2026-01-02');
        expect(page.selectedId).toBeNull();
        expect(invoke).toHaveBeenCalledWith('getBillingVisits', { date: '2026-01-02' });
    });

    it('opens the receipt behind a review line, fetched by its visit', async () => {
        await page.openReview({ id: 5, invoice_id: 2, visit_id: 2 });
        expect(invoke).toHaveBeenCalledWith('getBillingVisits', { visitId: 2 });
        expect(page.receipt).toMatchObject({ patientName: 'Bala', payment: { id: 5 } });
        await page.openReview({ id: 99, invoice_id: 2, visit_id: 2 });
        expect(dialog.open).toHaveBeenCalledWith(expect.objectContaining({ title: 'Receipt not opened' }));
    });

    it('says so when the day cannot be loaded', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => { });
        invoke.mockRejectedValue(new Error('offline'));
        await page.reload();
        expect(page.loadError).toBe('Payments could not be loaded.');
    });
});
