// An "add to calendar" file for a confirmed visit. Times are IST.

const escape = (text: string) => text.replace(/[\\;,]/g, (c) => `\\${c}`).replace(/\n/g, '\\n');
const stamp = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

export function visitCalendar(visit: { ref: string; date: string; time: string; clinic: string; address?: string }, now = Date.now()): string {
    const start = Date.parse(`${visit.date}T${visit.time}:00+05:30`);
    return [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//NalamDesk//NalamBook//EN',
        'BEGIN:VEVENT',
        `UID:${visit.ref}@nalambook`,
        `DTSTAMP:${stamp(now)}`,
        `DTSTART:${stamp(start)}`,
        `DTEND:${stamp(start + 30 * 60 * 1000)}`,
        `SUMMARY:${escape(`Visit at ${visit.clinic}`)}`,
        ...(visit.address ? [`LOCATION:${escape(visit.address)}`] : []),
        'END:VEVENT',
        'END:VCALENDAR',
        ''
    ].join('\r\n');
}

export function downloadCalendar(text: string): void {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/calendar' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'visit.ics';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}
