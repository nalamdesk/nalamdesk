import { describe, expect, it } from 'vitest';
import { recoverySheet } from './recovery-sheet';

const codes = [1, 2, 3, 4, 5].map((n) => `CODE${n}-AAAA-BBBB`);

describe('the printed recovery codes', () => {
    const pdf = new TextDecoder().decode(recoverySheet('123456789012', codes, new Date(2026, 11, 27)));

    it('is one page carrying the Organisation ID and every code', () => {
        expect(pdf.startsWith('%PDF-1.4\n')).toBe(true);
        expect(pdf).toContain('/Count 1');
        expect(pdf).toContain('Organisation ID: 123456789012');
        expect(pdf).toContain('Made on 27 December 2026');
        codes.forEach((code, i) => expect(pdf).toContain(`${i + 1}.  ${code}`));
    });

    it('points a reader at every object', () => {
        const table = Number(/startxref\n(\d+)\n/.exec(pdf)![1]);
        expect(pdf.slice(table, table + 4)).toBe('xref');
        const offsets = [...pdf.slice(table).matchAll(/^(\d{10}) 00000 n $/gm)].map((match) => Number(match[1]));
        offsets.forEach((offset, i) => expect(pdf.slice(offset)).toMatch(new RegExp(`^${i + 1} 0 obj\\n`)));
        expect(offsets).toHaveLength(7);
    });

    it('keeps brackets in what it prints from breaking the page', () => {
        expect(new TextDecoder().decode(recoverySheet('a(b)c', [], new Date()))).toContain('a\\(b\\)c');
    });
});
