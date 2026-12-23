import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// An empty allergy list means nobody recorded one, not that the patient has none.
describe('allergy wording', () => {
    it.each([
        'visits/visit/visit.component.ts',
        'patients/patient-details/patient-details.component.ts',
    ])('%s never calls an empty list "no known allergies"', (file) => {
        const template = readFileSync(resolve(__dirname, '..', file), 'utf8');
        expect(template).not.toContain('No Known Allergies');
        expect(template).toMatch(/!\w*[sS]afetyContext\.has_active_allergies[^>]*data-testid="allergy-none">\s*\{\{ 'No allergies recorded' \| t \}\}/);
        expect(template).toMatch(/[sS]afetyContext\?\.has_active_allergies/);
    });
});
