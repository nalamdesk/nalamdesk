// What a clinic puts on its NalamBook page and the hours it takes bookings in.
// Saved per facility; the open times patients see are worked out from it.

/** `['09:00', '12:30']` */
export type HourRange = [string, string];

export interface BookingProfile {
    name: string;
    city: string;
    /** Local Government Directory codes (places.json); 0 when not chosen. */
    state: number;
    district: number;
    taluk: number;
    specialty: string;
    doctor: string;
    address: string;
    phone: string;
    /** The page's address, `/<slug>`. Empty until the cloud has given one. */
    slug: string;
    /** Seven days, Monday first. An empty day is closed. */
    hours: HourRange[][];
    /** Length of one visit. */
    minutes: 10 | 15 | 30;
    /** How far ahead patients can book. */
    weeks: 1 | 2;
    daysOff: string[];
}

export interface OpenTime {
    date: string;
    time: string;
}

export const VISIT_MINUTES = [10, 15, 30] as const;
export const HOURS_PER_DAY = 4;
/** The cloud takes at most this many days, and times a day, in one publish. */
const PUBLISH_DAYS = 14;
const TIMES_PER_DAY = 96;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

export function emptyProfile(): BookingProfile {
    return {
        name: '', city: '', state: 0, district: 0, taluk: 0, specialty: '', doctor: '', address: '', phone: '', slug: '',
        hours: Array.from({ length: 7 }, () => []), minutes: 15, weeks: 2, daysOff: []
    };
}

const line = (value: unknown, max: number) =>
    typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';

/** A saved or submitted profile with anything unusable left out. */
export function cleanProfile(value: unknown): BookingProfile {
    const from = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
    const days = Array.isArray(from['hours']) ? from['hours'] : [];
    const code = (key: string) => (Number.isInteger(from[key]) && (from[key] as number) > 0 ? from[key] as number : 0);
    // A district means nothing without its state, nor a taluk without its district.
    const state = code('state');
    const district = state ? code('district') : 0;
    return {
        state,
        district,
        taluk: district ? code('taluk') : 0,
        name: line(from['name'], 80),
        city: line(from['city'], 80),
        specialty: line(from['specialty'], 80),
        doctor: line(from['doctor'], 80),
        address: line(from['address'], 200),
        phone: line(from['phone'], 20),
        slug: line(from['slug'], 40).toLowerCase(),
        hours: Array.from({ length: 7 }, (_, day) => (Array.isArray(days[day]) ? days[day] : [])
            .filter((range: unknown): range is HourRange => Array.isArray(range)
                && TIME.test(String(range[0])) && TIME.test(String(range[1])) && range[0] < range[1])
            .slice(0, HOURS_PER_DAY)
            .map((range: HourRange): HourRange => [range[0], range[1]])),
        minutes: VISIT_MINUTES.find((m) => m === Number(from['minutes'])) ?? 15,
        weeks: Number(from['weeks']) === 1 ? 1 : 2,
        daysOff: [...new Set((Array.isArray(from['daysOff']) ? from['daysOff'] : [])
            .filter((d): d is string => typeof d === 'string' && DATE.test(d)))].sort()
    };
}

/** True once any day has opening hours; until then nothing is published by itself. */
export const hasHours = (profile: BookingProfile): boolean => profile.hours.some((day) => day.length > 0);

/** Clinics and the booking service keep India time, whatever this computer is set to. */
export function indiaNow(nowMs: number): { date: string; time: string } {
    const shifted = new Date(nowMs + (5 * 60 + 30) * 60_000).toISOString();
    return { date: shifted.slice(0, 10), time: shifted.slice(11, 16) };
}

export function addDays(date: string, days: number): string {
    const at = new Date(`${date}T00:00:00Z`);
    at.setUTCDate(at.getUTCDate() + days);
    return at.toISOString().slice(0, 10);
}

/** Monday is 0. */
export const weekdayIndex = (date: string): number => (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7;

const minutesOf = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
const timeOf = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

/** The dates a publish replaces: all the cloud takes, so shortening the booking window closes the rest. */
export const publishDates = (today: string): string[] =>
    Array.from({ length: PUBLISH_DAYS }, (_, day) => addDays(today, day));

/**
 * The open times for the coming days: the weekly hours cut into visits, less
 * days off, times already past and times an appointment occupies.
 */
export function openTimes(profile: BookingProfile, nowMs: number, booked: OpenTime[] = []): OpenTime[] {
    const now = indiaNow(nowMs);
    const off = new Set(profile.daysOff);
    const open: OpenTime[] = [];
    for (const date of publishDates(now.date).slice(0, profile.weeks * 7)) {
        if (off.has(date)) continue;
        const taken = booked.filter((b) => b.date === date && TIME.test(b.time)).map((b) => minutesOf(b.time));
        const times = new Set<number>();
        for (const [from, to] of profile.hours[weekdayIndex(date)] ?? []) {
            for (let start = minutesOf(from); start + profile.minutes <= minutesOf(to); start += profile.minutes) {
                if (date === now.date && start <= minutesOf(now.time)) continue;
                if (taken.some((at) => Math.abs(at - start) < profile.minutes)) continue;
                times.add(start);
            }
        }
        open.push(...[...times].sort((a, b) => a - b).slice(0, TIMES_PER_DAY).map((start) => ({ date, time: timeOf(start) })));
    }
    return open;
}
