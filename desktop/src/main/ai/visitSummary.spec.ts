import { describe, expect, it } from 'vitest';
import { acceptSummary, buildMessages, isFaithful, needsModel, recordLine } from './visitSummary';

const notes = 'complains of chest pain on walking uphill since 1 week, relieved by rest, no breathlessness, no sweating, '
    + 'father had heart attack at 60\nExamination: heart sounds normal, no murmur, BP 150/90';

describe('isFaithful', () => {
    it('accepts a line made by crossing words out', () => {
        expect(isFaithful(notes, 'chest pain on walking uphill since 1 week, no breathlessness, no sweating; BP 150/90.')).toBe(true);
    });

    it('rejects a word, number or claim the notes do not have', () => {
        expect(isFaithful(notes, 'chest pain since 1 week, BP stable.')).toBe(false);
        expect(isFaithful(notes, 'chest pain since 2 week.')).toBe(false);
        expect(isFaithful(notes, 'BP 150/80.')).toBe(false);
    });

    it('rejects a lost or an added "no"', () => {
        expect(isFaithful(notes, 'chest pain, breathlessness.')).toBe(false);
        expect(isFaithful(notes, 'no chest pain.')).toBe(false);
        expect(isFaithful(notes, 'no breathlessness, sweating.')).toBe(false);
        expect(isFaithful('denies cough, fever', 'fever')).toBe(false);
        expect(isFaithful('denies cough, fever', 'denies cough, fever')).toBe(true);
        expect(isFaithful('straight leg raise negative on both sides', 'straight leg raise on both sides')).toBe(false);
    });

    it('rejects a family history retold as the patient\'s own', () => {
        expect(isFaithful(notes, 'chest pain; heart attack at 60.')).toBe(false);
        expect(isFaithful(notes, 'chest pain; father had heart attack at 60.')).toBe(true);
    });

    it('rejects a phrase stitched together from two places, or reordered', () => {
        const knees = 'pain in left knee for a week, swelling of right ankle since today';
        expect(isFaithful(knees, 'pain of right ankle.')).toBe(false);
        expect(isFaithful(knees, 'swelling of right ankle, pain in left knee.')).toBe(false);
        expect(isFaithful(knees, 'pain in left knee, swelling of right ankle.')).toBe(true);
    });

    it('keeps the question mark of an uncertain note', () => {
        expect(isFaithful('headache, ? migraine', 'headache, migraine')).toBe(false);
        expect(isFaithful('headache, ? migraine', 'headache, ? migraine')).toBe(true);
    });

    it('will not leave out a word the notes would mislead without', () => {
        const mistake = 'giddiness since last week, has been taking the tablet twice a day by mistake';
        expect(isFaithful(mistake, 'giddiness since last week.')).toBe(false);
        expect(isFaithful('rash since today, allergic to sulfa drugs', 'rash since today.')).toBe(false);
    });

    it('works with notes in Indian scripts', () => {
        expect(isFaithful('தலைவலி 3 நாட்கள், காய்ச்சல் இல்லை', 'தலைவலி 3 நாட்கள்')).toBe(true);
        expect(isFaithful('தலைவலி 3 நாட்கள்', 'காய்ச்சல் 3 நாட்கள்')).toBe(false);
    });
});

describe('acceptSummary', () => {
    it('returns the line only when it is faithful, one line and shorter', () => {
        expect(acceptSummary(notes, '<think>\n\n</think>\n\nchest pain on walking uphill, BP 150/90.'))
            .toBe('chest pain on walking uphill, BP 150/90.');
        expect(acceptSummary(notes, 'chest pain.\nBP 150/90.')).toBeNull();
        expect(acceptSummary(notes, notes.replace('\n', ' '))).toBeNull();
        expect(acceptSummary(notes, 'The patient has angina.')).toBeNull();
        expect(acceptSummary(notes, '')).toBeNull();
    });
});

describe('the record\'s own facts', () => {
    it('copies date, diagnosis and medicines, and keeps the notes', () => {
        expect(recordLine({
            id: 4, date: '2026-10-05 10:00:00', diagnosis: 'Migraine', diagnosis_type: 'Provisional',
            symptoms: 'headache', examination_notes: 'BP 120/80',
            prescription: [{ medicine: 'Naproxen', dosage: '500 mg' }, { medicine: '' }]
        })).toEqual({
            visitId: 4, date: '2026-10-05 10:00:00', diagnosis: 'Migraine (provisional)', medicines: ['Naproxen 500 mg'],
            notes: 'headache\nExamination: BP 120/80', summary: null
        });
    });

    it('does not ask the model about short or very long notes', () => {
        expect(needsModel('headache since two days')).toBe(false);
        expect(needsModel(notes)).toBe(true);
        expect(needsModel('word '.repeat(400))).toBe(false);
    });

    it('never gives the model the diagnosis or medicines, only the notes', () => {
        const messages = buildMessages('the notes');
        expect(messages.at(-1)).toEqual({ role: 'user', content: 'the notes' });
        expect(messages[0].role).toBe('system');
    });
});
