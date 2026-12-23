import { describe, it, expect } from 'vitest';
import { medicineMatchesAllergy } from './allergy-match';

describe('medicineMatchesAllergy', () => {
    const augmentin = { medicine: 'Augmentin 625', generic_name: 'Amoxicillin + Clavulanate', brand_name: 'Augmentin' };
    const moxikind = { medicine: 'Moxikind 500', generic_name: 'Amoxicillin', brand_name: 'Moxikind' };
    const ecosprin = { medicine: 'Ecosprin 75', generic_name: 'Aspirin', brand_name: 'Ecosprin' };

    it.each([
        ['Penicillin', augmentin],
        ['Penicillin', moxikind],
        ['penicillins', { medicine: 'Amoxicillin' }],
        ['Penicillin allergy', { medicine: 'Ampicillin' }],
        ['Aspirin', ecosprin],
        ['Acetylsalicylic acid', ecosprin],
        ['Aspirin', { medicine: 'Acetylsalicylic acid' }],
        ['Amoxicillin', moxikind],
        ['Amoxycillin', augmentin],
        ['Clavulanate', augmentin],
        ['Sulfa drugs', { medicine: 'Septran', generic_name: 'Sulphamethoxazole + Trimethoprim' }],
        ['Cephalosporins', { medicine: 'Zifi 200', generic_name: 'Cefixime' }],
        ['NSAIDs', { medicine: 'Brufen 400', generic_name: 'Ibuprofen' }],
        // Related families.
        ['Penicillin', { medicine: 'Zifi 200', generic_name: 'Cefixime' }],
        ['penicillin', { medicine: 'Ceftriaxone' }],
        ['Aspirin', { medicine: 'Brufen 400', generic_name: 'Ibuprofen' }],
        ['Acetylsalicylic acid', { medicine: 'Diclofenac' }],
        // An allergy to one medicine of a family.
        ['Amoxicillin', { medicine: 'Ampicillin' }],
        ['Ampicillin', moxikind],
        ['Amoxicillin', { medicine: 'Zifi 200', generic_name: 'Cefixime' }],
        ['Cefixime', { medicine: 'Ceftriaxone' }],
        ['Cephalosporins', moxikind],
        ['Penicillin', { medicine: 'Meropenem' }],
        ['Ibuprofen', ecosprin],
        ['Diclofenac sodium', { medicine: 'Brufen 400', generic_name: 'Ibuprofen' }],
        ['Co-trimoxazole', { medicine: 'Sulfadiazine' }],
        ['Sulfa', { medicine: 'Celecoxib 200' }],
        ['Aspirin', { medicine: 'Mesalazine' }],
        ['Salicylates', { medicine: 'Sulfasalazine' }],
    ])('stops %s for a line picked from the list', (substance, line) => {
        expect(medicineMatchesAllergy(line, substance)).toBe(true);
    });

    it('knows the seeded brands when the name is typed by hand', () => {
        expect(medicineMatchesAllergy({ medicine: 'Augmentin 625' }, 'Penicillin')).toBe(true);
        expect(medicineMatchesAllergy({ medicine: 'ecosprin 75' }, 'Aspirin')).toBe(true);
    });

    it('still matches on the name alone, either way round', () => {
        expect(medicineMatchesAllergy({ medicine: 'Penicillin V 250' }, 'penicillin')).toBe(true);
        expect(medicineMatchesAllergy({ name: 'Aspirin' }, 'Aspirin and related')).toBe(true);
    });

    it.each([
        ['Penicillin', { medicine: 'Azithral 500', generic_name: 'Azithromycin' }],
        ['Penicillin', { medicine: 'D-Penicillamine' }],
        ['Aspirin', { medicine: 'Crocin 500', generic_name: 'Paracetamol' }],
        ['Ibuprofen', { medicine: 'Mesalazine' }],
        ['Ibuprofen', { medicine: 'Crocin 500', generic_name: 'Paracetamol' }],
        ['Cefixime', { medicine: 'Azithral 500', generic_name: 'Azithromycin' }],
        ['Sulfa', { medicine: 'Autrin', generic_name: 'Ferrous sulfate + Folic acid' }],
        ['Peanuts', augmentin],
        ['', augmentin],
    ])('does not stop %s for an unrelated medicine', (substance, line) => {
        expect(medicineMatchesAllergy(line, substance)).toBe(false);
    });
});
