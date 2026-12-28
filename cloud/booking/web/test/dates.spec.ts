import { describe, expect, it } from 'vitest';
import { visitCalendar } from '../src/lib/calendar';
import { hoursLines, nearDate, timeLabel } from '../src/lib/dates';
import { saveVisit, savedVisits } from '../src/lib/visits';

describe('dates and hours', () => {
    it('reads times and near dates the way clinics say them', () => {
        expect([timeLabel('00:05'), timeLabel('12:00'), timeLabel('16:30')]).toEqual(['12:05 am', '12:00 pm', '4:30 pm']);
        expect([nearDate('2026-10-19', '2026-10-19'), nearDate('2026-10-20', '2026-10-19'), nearDate('2026-10-21', '2026-10-19')]).toEqual(['today', 'tomorrow', 'Wed 21 Oct']);
    });

    it('groups days with the same opening hours', () => {
        const day: [string, string][] = [['09:00', '12:30']];
        expect(hoursLines([day, day, day, day, day, [['09:00', '11:00']], []])).toEqual(['Mon to Fri, 9 am to 12:30 pm', 'Sat, 9 am to 11 am']);
    });

    it('writes a calendar entry in IST', () => {
        const file = visitCalendar({ ref: 'R', date: '2026-10-20', time: '09:30', clinic: 'A, B' }, 0);
        expect(file).toContain('DTSTART:20261020T040000Z');
        expect(file).toContain('SUMMARY:Visit at A\\, B');
    });
});

describe('visits on this device', () => {
    it('drops visits that are over', () => {
        localStorage.clear();
        saveVisit({ ref: 'OLD', clinicName: 'A', date: '2000-01-01', time: '10:00', status: 'Accepted' });
        saveVisit({ ref: 'NEW', clinicName: 'A', date: '2099-01-01', time: '10:00', status: 'Accepted' });
        expect(savedVisits().map((v) => v.ref)).toEqual(['NEW']);
    });
});
