import { describe, expect, it } from 'vitest';
import { billingSummary, localDay, rupees } from './billing-state';

const invoice = (over: any = {}) => ({
    status: 'unpaid', total: 300, payments: [], balance: { total: 300, paid: 0, due: 300 }, ...over
});
const visit = (invoices: any[] = [], over: any = {}) => ({ suggested_fee: 300, fee_charged: invoices.length > 0, invoices, ...over });

describe('billingSummary', () => {
    it('offers the suggested fee before any invoice exists', () => {
        expect(billingSummary(visit())).toMatchObject({ state: 'noinvoice', toPay: 300, billed: 0, toCollect: true });
        expect(billingSummary(visit([], { suggested_fee: 0 }))).toMatchObject({ state: 'nofee', toPay: 0, toCollect: false });
    });

    it('counts what is still owed, and ignores voided invoices', () => {
        expect(billingSummary(visit([invoice()]))).toMatchObject({ state: 'unpaid', toPay: 300, toCollect: true });
        const part = invoice({ status: 'partial', balance: { total: 300, paid: 100, due: 200 } });
        expect(billingSummary(visit([part]))).toMatchObject({ state: 'part', toPay: 200, paid: 100 });
        const paid = invoice({ status: 'paid', balance: { total: 300, paid: 300, due: 0 } });
        expect(billingSummary(visit([paid]))).toMatchObject({ state: 'paid', billed: 300, toCollect: false });
        expect(billingSummary(visit([invoice({ status: 'voided' })], { fee_charged: false })))
            .toMatchObject({ state: 'noinvoice', billed: 0 });
    });

    it('does not chase money that was refunded on purpose', () => {
        const refunded = invoice({ status: 'refunded', payments: [{ kind: 'payment' }, { kind: 'reversal' }] });
        expect(billingSummary(visit([refunded]))).toMatchObject({ state: 'refunded', toCollect: false, toPay: 300 });
        // A second, untouched invoice on the same visit is still owed.
        expect(billingSummary(visit([refunded, invoice()]))).toMatchObject({ state: 'unpaid', toCollect: true });
    });

    it('never asks for money on a visit entered in error', () => {
        expect(billingSummary(visit([invoice()], { entered_in_error: true }))).toMatchObject({ state: 'error', toCollect: false });
    });

    it('writes days and rupees the way the clinic reads them', () => {
        expect(localDay(new Date(2026, 0, 5, 23, 30))).toBe('2026-01-05');
        expect(rupees(125000.5)).toBe('₹1,25,000.5');
    });
});
