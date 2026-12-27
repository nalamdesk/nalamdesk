import { afterEach, describe, expect, it } from 'vitest';
import { documentName, fileDate, finishPrint, preparePrint } from './print';

describe('printing', () => {
  afterEach(() => {
    finishPrint();
    document.body.innerHTML = '';
  });

  it('names a file from what is known, without characters a file system refuses', () => {
    expect(documentName('Receipt', 'RCP-100009', 'Asha R / Kumar', '2026-12-27')).toBe('Receipt-RCP-100009-Asha-R-Kumar-2026-12-27');
    expect(documentName('Visit', null, undefined, '')).toBe('Visit');
    expect(documentName()).toBe('NalamDesk');
    expect(fileDate(new Date(2026, 0, 5))).toBe('2026-01-05');
    expect(fileDate('not a date')).toBe('');
  });

  it('prints only a copy of the sheet, under its own name, and puts the page back', () => {
    document.title = 'NalamDesk';
    document.body.innerHTML = '<main><div id="sheet">Total 300</div></main>';
    preparePrint('Receipt-1', document.getElementById('sheet'));
    preparePrint('Receipt-1', document.getElementById('sheet'));
    expect(document.title).toBe('Receipt-1');
    expect(document.querySelectorAll('body > .print-root')).toHaveLength(1);
    expect(document.querySelector('.print-root')?.textContent).toBe('Total 300');

    window.dispatchEvent(new Event('afterprint'));
    expect(document.title).toBe('NalamDesk');
    expect(document.querySelector('.print-root')).toBeNull();
  });
});
