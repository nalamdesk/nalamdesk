import { describe, expect, it } from 'vitest';
import { cleanProfile, emptyProfile, hasHours, indiaNow, openTimes, publishDates } from './booking-profile';

// Monday 2026-10-19, 10:05 in India.
const NOW = Date.parse('2026-10-19T04:35:00Z');
const monday = (ranges: [string, string][]) => ({ ...emptyProfile(), minutes: 30 as const, hours: [ranges, [], [], [], [], [], []] });

describe('booking profile', () => {
    it('keeps only usable values', () => {
        const profile = cleanProfile({
            name: '  Arogya   Clinic ', minutes: 45, weeks: 9,
            hours: [[['09:00', '12:00'], ['13:00', '12:00'], ['9:00', '10:00'], 'x']],
            daysOff: ['2026-10-20', 'soon', '2026-10-20']
        });
        expect(profile).toMatchObject({ name: 'Arogya Clinic', minutes: 15, weeks: 2, daysOff: ['2026-10-20'] });
        expect(profile.hours).toHaveLength(7);
        expect(profile.hours[0]).toEqual([['09:00', '12:00']]);
        expect(hasHours(profile)).toBe(true);
        expect(hasHours(cleanProfile(null))).toBe(false);
    });

    it('keeps a district only with its state, and a taluk only with its district', () => {
        expect(cleanProfile({ state: 33, district: 569, taluk: 5898 })).toMatchObject({ state: 33, district: 569, taluk: 5898 });
        expect(cleanProfile({ district: 569, taluk: 5898 })).toMatchObject({ state: 0, district: 0, taluk: 0 });
        expect(cleanProfile({ state: 33, district: '569', taluk: 5898 })).toMatchObject({ state: 33, district: 0, taluk: 0 });
    });

    it('reads the clock in India', () => {
        expect(indiaNow(Date.parse('2026-10-19T19:00:00Z'))).toEqual({ date: '2026-10-20', time: '00:30' });
    });

    it('cuts the hours into visits, leaving out what has passed or is booked', () => {
        const times = openTimes(monday([['09:00', '12:15']]), NOW, [
            { date: '2026-10-19', time: '11:15' }, { date: '2026-10-26', time: '09:00' }
        ]);
        expect(times.filter((t) => t.date === '2026-10-19').map((t) => t.time)).toEqual(['10:30']);
        expect(times.filter((t) => t.date === '2026-10-26').map((t) => t.time)).toEqual(['09:30', '10:00', '10:30', '11:00', '11:30']);
    });

    it('closes days off and stops at the booking window', () => {
        const profile = { ...monday([['17:00', '18:00']]), weeks: 1 as const };
        expect(openTimes(profile, NOW).map((t) => t.date)).toEqual(['2026-10-19', '2026-10-19']);
        expect(openTimes({ ...profile, daysOff: ['2026-10-19'] }, NOW)).toEqual([]);
        expect(publishDates('2026-10-19')).toHaveLength(14);
    });
});
