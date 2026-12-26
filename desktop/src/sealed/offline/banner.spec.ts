import { describe, expect, it } from 'vitest';
import { apartText, entered, workName } from './banner';

describe('what staff are told', () => {
    it('counts what is only on this device', () => {
        expect(apartText({ cutOff: false, saves: 0 })).toBe('');
        expect(apartText({ cutOff: true, saves: 0 })).toBe('Working without internet.');
        expect(apartText({ cutOff: true, saves: 1 })).toContain('1 save is only');
        expect(apartText({ cutOff: true, saves: 3 })).toContain('3 saves are only');
    });

    it('lists what was entered', () => {
        expect(entered(JSON.stringify([{ name: 'Made Up', mobile: '900', email: null }]))).toEqual(['name: Made Up', 'mobile: 900']);
        expect(entered(null)).toEqual([]);
        expect(workName('recordPayment')).toBe('Payment');
        expect(workName(null)).toBe('A save');
    });
});
