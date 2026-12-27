import { describe, expect, it } from 'vitest';
import { receiptFileName } from './payment-receipt.component';

describe('the name a receipt is saved under', () => {
    const invoice = { number: 'INV-0004' };

    it('says what it is, its number, whose and which day', () => {
        expect(receiptFileName(invoice, { kind: 'payment', receipt_no: 'RCT/2026/7' }, 'Meena  K.', new Date(2026, 11, 7, 10)))
            .toBe('Receipt_RCT-2026-7_Meena-K_2026-12-07');
        expect(receiptFileName(invoice, { kind: 'reversal' }, 'மீனா', new Date(2026, 0, 2))).toBe('Refund_INV-0004_மீனா_2026-01-02');
    });

    it('leaves out what it does not know', () => {
        expect(receiptFileName(invoice, null, '', 'not a date')).toBe('Receipt_INV-0004');
    });
});
