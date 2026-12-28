// Dates and times as clinics and patients read them. Everything is IST.

const IST_OFFSET_MS = 330 * 60 * 1000;

export const istToday = (now = Date.now()) => new Date(now + IST_OFFSET_MS).toISOString().slice(0, 10);

export function addDays(date: string, days: number): string {
    const d = new Date(`${date}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
}

const format = (date: string, options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat('en-GB', { ...options, timeZone: 'UTC' }).format(new Date(`${date}T00:00:00Z`));

/** `Tue` */
export const weekday = (date: string) => format(date, { weekday: 'short' });
/** Monday is 0, the order clinic hours are published in. */
export const weekdayIndex = (date: string) => (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7;
/** `29` */
export const dayNumber = (date: string) => format(date, { day: 'numeric' });
/** `29 Dec` */
export const dayMonth = (date: string) => format(date, { day: 'numeric', month: 'short' });
/** `Tue 29 Dec` */
export const shortDate = (date: string) => `${weekday(date)} ${dayMonth(date)}`;
/** `Tuesday 29 December` */
export const longDate = (date: string) => `${format(date, { weekday: 'long' })} ${format(date, { day: 'numeric', month: 'long' })}`;

/** `today`, `tomorrow`, or `Wed 30 Dec`. */
export function nearDate(date: string, today = istToday()): string {
    if (date === today) return 'today';
    if (date === addDays(today, 1)) return 'tomorrow';
    return shortDate(date);
}

/** `16:30` -> `4:30 pm` */
export function timeLabel(time: string): string {
    const [h, m] = time.split(':').map(Number) as [number, number];
    return `${h % 12 === 0 ? 12 : h % 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`;
}

/** `16:30` -> `4:30`, for buttons under a Morning or Evening heading. */
export const clockLabel = (time: string) => timeLabel(time).slice(0, -3);

const WEEK = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const short = (time: string) => timeLabel(time).replace(':00', '');

/** Opening hours as few lines as possible: `Mon to Sat, 9 am to 12:30 pm`. */
export function hoursLines(hours: [string, string][][] | undefined): string[] {
    if (!hours) return [];
    const days = hours.map((ranges) => ranges.map(([from, to]) => `${short(from)} to ${short(to)}`).join(' and '));
    const lines: string[] = [];
    for (let i = 0; i < days.length; i++) {
        let j = i;
        while (j + 1 < days.length && days[j + 1] === days[i]) j++;
        if (days[i]) lines.push(`${i === j ? WEEK[i] : `${WEEK[i]} to ${WEEK[j]}`}, ${days[i]}`);
        i = j;
    }
    return lines;
}
