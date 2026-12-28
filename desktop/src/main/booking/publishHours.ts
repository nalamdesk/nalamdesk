import { hasHours, indiaNow, openTimes, publishDates, type BookingProfile, type OpenTime } from '../../shared/booking-profile';
import { serverUnit, type Unit } from '../services/unit';
import type { BookingInboxService } from './BookingInboxService';

export interface HoursStore {
    getBookingProfile(): BookingProfile;
    getAppointments(date: string): { time?: string | null; status?: string | null }[];
}

/**
 * Publishes the open times of the coming days from the saved weekly hours.
 * Times patients hold or have booked are kept by the cloud. Returns how many
 * were published, or null when no hours have been set, so that times chosen by
 * hand before weekly hours existed are left alone.
 */
export async function publishHours(
    booking: Pick<BookingInboxService, 'publishSlots'>, store: HoursStore, unit: Unit = serverUnit, nowMs: number = Date.now()
): Promise<number | null> {
    const today = indiaNow(nowMs).date;
    const { profile, booked } = await unit(() => {
        const profile = store.getBookingProfile();
        const booked: OpenTime[] = [];
        if (hasHours(profile)) {
            for (const date of publishDates(today).slice(0, profile.weeks * 7)) {
                for (const appointment of store.getAppointments(date)) {
                    if (appointment.status !== 'cancelled' && appointment.time) booked.push({ date, time: appointment.time.slice(0, 5) });
                }
            }
        }
        return { profile, booked };
    });
    if (!hasHours(profile)) return null;
    return booking.publishSlots(publishDates(today), openTimes(profile, nowMs, booked));
}
