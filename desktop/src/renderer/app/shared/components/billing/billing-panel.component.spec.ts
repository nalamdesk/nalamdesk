import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BillingPanelComponent } from './billing-panel.component';

const zone = { run: (fn: () => any) => fn() } as any;

const unpaid = { id: 3, number: 'INV-100003', status: 'unpaid', items: [], payments: [], balance: { total: 300, paid: 0, due: 300 } };

describe('BillingPanelComponent', () => {
    let visit: any;
    let invoke: ReturnType<typeof vi.fn>;
    let dialog: { open: ReturnType<typeof vi.fn> };
    let panel: BillingPanelComponent;

    beforeEach(async () => {
        visit = { visit_id: 7, suggested_fee: 300, fee_charged: false, invoices: [] };
        invoke = vi.fn(async (method: string) => {
            if (method === 'getBillingVisits') return [structuredClone(visit)];
            if (method === 'getPublicSettings') return { clinic_name: 'Fee Clinic' };
            if (method === 'recordPayment') return { id: 9, receipt_no: 'RCP-100009', kind: 'payment', amount: 300, method: 'cash' };
            return {};
        });
        dialog = { open: vi.fn(async () => true) };
        panel = new BillingPanelComponent({ invoke } as any, zone, dialog as any, { success: vi.fn() } as any);
        panel.visitId = 7;
        panel.ngOnChanges();
        await vi.waitFor(() => expect(panel.visit).not.toBeNull());
    });

    const sent = (method: string) => invoke.mock.calls.filter((call) => call[0] === method).map((call) => call[1]);

    it('bills the suggested fee alone, with its total shown first', async () => {
        expect(panel.clinicName).toBe('Fee Clinic');
        expect(panel.showFee).toBe(true);
        expect(panel.draftTotal).toBe(300);
        expect(panel.canCreate).toBe(true);
        await panel.createInvoice();
        expect(sent('createInvoice')).toEqual([{ visitId: 7, items: [], consultationFee: 300, discount: 0, tax: 0 }]);
    });

    it('bills the fee the desk changed it to, plus charge lines', async () => {
        panel.consultationFee = 250;
        panel.addChargeLine();
        panel.newChargeItems[0] = { description: 'X-ray', quantity: 2, rate: 100 };
        expect(panel.draftTotal).toBe(450);
        await panel.createInvoice();
        expect(sent('createInvoice')[0]).toMatchObject({ consultationFee: 250, items: [{ description: 'X-ray', quantity: 2, rate: 100 }] });
        expect(panel.newChargeItems).toEqual([]);
    });

    it('needs a charge line when there is no fee to add', () => {
        panel.visit = { ...visit, suggested_fee: 0 };
        expect(panel.showFee).toBe(false);
        expect(panel.canCreate).toBe(false);
        panel.addChargeLine();
        panel.newChargeItems[0].description = 'Dressing';
        expect(panel.canCreate).toBe(true);
        panel.removeChargeLine(0);
        expect(panel.canCreate).toBe(false);
    });

    it('fills the amount with the balance, takes it once and offers an original receipt', async () => {
        visit = { ...visit, fee_charged: true, invoices: [unpaid] };
        await panel.load();
        expect(panel.payFormFor(3).amount).toBe(300);
        let release!: (value: any) => void;
        invoke.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
        const first = panel.recordPayment(panel.invoices[0]);
        const second = panel.recordPayment(panel.invoices[0]);
        release({ id: 9, receipt_no: 'RCP-100009' });
        await Promise.all([first, second]);
        expect(sent('recordPayment')).toHaveLength(1);
        expect(sent('recordPayment')[0]).toMatchObject({ invoiceId: 3, amount: 300, expectedDue: 300 });
        expect(panel.showReceipt).toBe(true);
        expect(panel.receiptReprint).toBe(false);
    });

    it('reuses the key when the same payment is retried, and not for a different one', async () => {
        visit = { ...visit, fee_charged: true, invoices: [unpaid] };
        await panel.load();
        const answer = invoke.getMockImplementation()!;
        invoke.mockImplementation(async (method: string) => {
            if (method === 'recordPayment') throw new Error('lost');
            return answer(method);
        });
        await panel.recordPayment(panel.invoices[0]);
        await panel.recordPayment(panel.invoices[0]);
        panel.payFormFor(3).amount = 100;
        await panel.recordPayment(panel.invoices[0]);
        const keys = sent('recordPayment').map((payload: any) => payload.clientKey);
        expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
        expect(keys[1]).toBe(keys[0]);
        expect(keys[2]).not.toBe(keys[0]);
        expect(dialog.open).toHaveBeenCalled();
    });

    it('drops everything typed when another visit is shown', async () => {
        panel.addChargeLine();
        panel.payFormFor(3).amount = 50;
        panel.visitId = 8;
        panel.ngOnChanges();
        expect(panel.newChargeItems).toEqual([]);
        expect(panel.payForm).toEqual({});
        expect(panel.visit).toBeNull();
    });

    it('keeps refunds and voids behind a reason', async () => {
        const payment = { id: 9, amount: 200 };
        const invoice = { id: 3, number: 'INV-100003', payments: [payment] };
        await panel.refundPayment(payment);
        expect(panel.isRefunding(invoice)).toBe(true);
        expect(panel.refundingPayment(invoice).id).toBe(9);
        await panel.refundPayment(payment);
        expect(sent('refundPayment')).toEqual([]);
        panel.refundForm.reason = 'Duplicate charge';
        await panel.refundPayment(payment);
        expect(sent('refundPayment')[0]).toMatchObject({ paymentId: 9, reason: 'Duplicate charge' });

        await panel.voidInvoice(invoice);
        expect(sent('voidInvoice')).toEqual([]);
        panel.voidReason[3] = 'Entered by mistake';
        await panel.voidInvoice(invoice);
        expect(sent('voidInvoice')).toEqual([{ invoiceId: 3, reason: 'Entered by mistake' }]);
    });
});
