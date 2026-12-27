import { describe, expect, it } from 'vitest';
import { rupeesInWords } from './amount-in-words';

describe('rupeesInWords', () => {
  it('counts the Indian way', () => {
    expect(rupeesInWords(0)).toBe('Rupees Zero Only');
    expect(rupeesInWords(300)).toBe('Rupees Three Hundred Only');
    expect(rupeesInWords(1250.5)).toBe('Rupees One Thousand Two Hundred Fifty and Fifty Paise Only');
    expect(rupeesInWords(12_345_678)).toBe('Rupees One Crore Twenty Three Lakh Forty Five Thousand Six Hundred Seventy Eight Only');
  });
});
