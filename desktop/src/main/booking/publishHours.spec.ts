import { describe, expect, it, vi } from 'vitest';
import { emptyProfile } from '../../shared/booking-profile';
import { publishHours } from './publishHours';

// Monday 2026-10-19, 08:00 in India.
const NOW = Date.parse('2026-10-19T02:30:00Z');

describe('publishHours', () => {
    it('leaves hand-picked times alone until weekly hours are set', async () => {
        const booking = { publishSlots: vi.fn(async () => 0) };
        const store = { getBookingProfile: () => emptyProfile(), getAppointments: vi.fn(() => []) };
        expect(await publishHours(booking, store, undefined, NOW)).toBeNull();
        expect(booking.publishSlots).not.toHaveBeenCalled();
    });

    it('replaces fourteen days with the hours less what is booked', async () => {
        const booking = { publishSlots: vi.fn(async (_dates: string[], slots: unknown[]) => slots.length) };
        const profile = { ...emptyProfile(), minutes: 30 as const, weeks: 1 as const, hours: [[['09:00', '10:30']], [], [], [], [], [], []] as [string, string][][] };
        const store = {
            getBookingProfile: () => profile,
            getAppointments: (date: string) => (date === '2026-10-19'
                ? [{ time: '09:00', status: 'booked' }, { time: '09:30', status: 'cancelled' }] : [])
        };
        expect(await publishHours(booking, store, undefined, NOW)).toBe(2);
        const [dates, slots] = booking.publishSlots.mock.calls[0]!;
        expect(dates).toHaveLength(14);
        expect(slots).toEqual([{ date: '2026-10-19', time: '09:30' }, { date: '2026-10-19', time: '10:00' }]);
    });
});
