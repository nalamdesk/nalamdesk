import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PaymentDeskComponent } from './payment-desk.component';

const zone = { run: (fn: () => any) => fn() } as any;

const invoice = (over: any = {}) => ({
    id: 3, number: 'INV-100003', status: 'unpaid', total: 300, items: [], payments: [],
    balance: { total: 300, paid: 0, due: 300 }, ...over
});

describe('PaymentDeskComponent', () => {
    let visit: any;
    let invoke: ReturnType<typeof vi.fn>;
    let dialog: { open: ReturnType<typeof vi.fn> };
    let desk: PaymentDeskComponent;

    /** Behaves like the ledger: an invoice appears, then it is paid. */
    const ledger = async (method: string, input: any) => {
        if (method === 'getBillingVisits') return [structuredClone(visit)];
        if (method === 'getPublicSettings') return { clinic_name: 'Fee Clinic' };
        if (method === 'createInvoice') {
            const total = input.consultationFee + input.items.reduce((sum: number, i: any) => sum + i.quantity * i.rate, 0);
            const made = invoice({ total, balance: { total, paid: 0, due: total } });
            visit = { ...visit, fee_charged: true, invoices: [made] };
            return made;
        }
        if (method === 'recordPayment') {
            const paid = { id: 9, receipt_no: 'RCP-100009', kind: 'payment', amount: input.amount, method: input.method };
            const [current] = visit.invoices;
            const due = current.balance.due - input.amount;
            visit = { ...visit, invoices: [{ ...current, status: due ? 'partial' : 'paid', payments: [paid],
                balance: { total: current.total, paid: input.amount, due } }] };
            return paid;
        }
        return {};
    };

    const open = async () => {
        desk = new PaymentDeskComponent({ invoke } as any, zone, dialog as any, { success: vi.fn() } as any);
        desk.visitId = 7;
        desk.ngOnChanges();
        await vi.waitFor(() => expect(desk.visit).not.toBeNull());
    };

    const sent = (method: string) => invoke.mock.calls.filter((call) => call[0] === method).map((call) => call[1]);

    beforeEach(() => {
        visit = { visit_id: 7, suggested_fee: 300, fee_charged: false, invoices: [] };
        invoke = vi.fn(ledger);
        dialog = { open: vi.fn(async () => true) };
    });

    it('bills the fee, takes cash and prints an original receipt from one press', async () => {
        vi.useFakeTimers();
        const print = vi.fn();
        await open();
        desk.printReceipt = print;
        expect(desk.amount).toBe(300);
        expect(desk.canTake).toBe(true);

        await desk.take(true);
        await vi.runAllTimersAsync();
        vi.useRealTimers();

        expect(sent('createInvoice')).toEqual([{ visitId: 7, items: [], consultationFee: 300, discount: 0, tax: 0 }]);
        expect(sent('recordPayment')[0]).toMatchObject({ invoiceId: 3, amount: 300, method: 'cash', expectedDue: 300 });
        expect(print).toHaveBeenCalledTimes(1);
        expect(desk.showReceipt).toBe(true);
        expect(desk.receiptReprint).toBe(false);
        expect(desk.headline).toBe('Paid');
    });

    it('records once however many times the button is pressed, and can skip the receipt', async () => {
        await open();
        await Promise.all([desk.take(false), desk.take(false)]);
        expect(sent('createInvoice')).toHaveLength(1);
        expect(sent('recordPayment')).toHaveLength(1);
        expect(desk.showReceipt).toBe(false);
        expect(desk.canTake).toBe(false);
    });

    it('takes part of the fee by UPI with its reference', async () => {
        await open();
        desk.method = 'upi';
        desk.reference = 'UTR-1';
        desk.amount = 100;
        await desk.take(false);
        expect(sent('recordPayment')[0]).toMatchObject({ amount: 100, method: 'upi', reference: 'UTR-1' });
        expect(desk.headline).toBe('To pay');
        expect(desk.amount).toBe(200);
    });

    it('keeps the invoice and takes nothing twice when the payment fails halfway', async () => {
        await open();
        let failures = 1;
        invoke.mockImplementation(async (method: string, input: any) => {
            if (method === 'recordPayment' && failures-- > 0) throw new Error('Connection lost');
            return ledger(method, input);
        });
        await desk.take(false);
        expect(dialog.open).toHaveBeenCalledWith(expect.objectContaining({ title: 'Payment failed' }));
        expect(desk.target.number).toBe('INV-100003');

        await desk.take(false);
        expect(sent('createInvoice')).toHaveLength(1);
        const [first, retry] = sent('recordPayment') as any[];
        expect(retry.clientKey).toBe(first.clientKey);
        expect(desk.headline).toBe('Paid');
    });

    it('takes nothing when the total changed under it', async () => {
        await open();
        desk.addLine();
        desk.newChargeItems[0] = { description: 'Dressing', quantity: 1, rate: 50 };
        // Another desk billed the fee first, so only the extra line is invoiced.
        invoke.mockImplementation(async (method: string, input: any) => ledger(method, method === 'createInvoice'
            ? { ...input, consultationFee: 0 } : input));
        await desk.take(true);
        expect(sent('recordPayment')).toHaveLength(0);
        expect(dialog.open).toHaveBeenCalledWith(expect.objectContaining({ title: 'No payment taken' }));
    });

    it('asks for a charge line when no fee is set', async () => {
        visit = { ...visit, suggested_fee: 0 };
        await open();
        expect(desk.showFee).toBe(false);
        expect(desk.canTake).toBe(false);
        desk.addLine();
        desk.newChargeItems[0] = { description: 'Dressing', quantity: 2, rate: 40 };
        expect(desk.amount).toBe(80);
        expect(desk.canTake).toBe(true);
    });

    it('offers no payment on a visit entered in error', async () => {
        visit = { ...visit, entered_in_error: true, fee_charged: true, invoices: [invoice()] };
        await open();
        expect(desk.target).toBeNull();
        expect(desk.drafting).toBe(false);
        expect(desk.canTake).toBe(false);
    });

    it('forgets what was typed when another patient is chosen', async () => {
        await open();
        desk.method = 'card';
        desk.amount = 10;
        desk.visitId = 8;
        desk.ngOnChanges();
        await vi.waitFor(() => expect(desk.visit).not.toBeNull());
        expect(desk.method).toBe('cash');
        expect(desk.amount).toBe(300);
    });
});
