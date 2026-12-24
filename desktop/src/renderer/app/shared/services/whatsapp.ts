import type { I18nService, Language } from '../../i18n/i18n.service';

const LOCALES: Record<Language, string> = { en: 'en-IN', ta: 'ta-IN', hi: 'hi-IN' };

/**
 * A stored mobile as WhatsApp wants it: digits with the country code, no "+".
 * A bare ten-digit number is Indian. Anything that cannot be read as one
 * number gives null, so no button is offered for it.
 */
export function whatsappNumber(raw: string | null | undefined): string | null {
    const text = String(raw ?? '').trim();
    // A "+" only ever opens a number; one further in means two were typed.
    const international = /^\(?\+/.test(text);
    const rest = international ? text.replace('+', '') : text;
    if (!rest || /[^\d\s().-]/.test(rest)) return null;
    const digits = rest.replace(/\D/g, '');
    if (international && !digits.startsWith('91')) return /^[1-9]\d{7,14}$/.test(digits) ? digits : null;
    // What follows "+91" is read like any Indian number, a leading 0 included.
    let local = international ? digits.slice(2) : digits;
    if (local.length === 11 && local.startsWith('0')) local = local.slice(1);
    else if (!international && local.length === 12 && local.startsWith('91')) local = local.slice(2);
    return /^[6-9]\d{9}$/.test(local) ? `91${local}` : null;
}

/** A link that opens the chat with the message typed and not yet sent. */
export function whatsappLink(number: string, message: string): string {
    return `https://wa.me/${number}?text=${encodeURIComponent(message)}`;
}

/**
 * The wording for a confirmation or reminder. It carries only the clinic's
 * name, the date and the time: the message may be read by whoever holds the
 * phone, so it never says who the patient is or why they are coming.
 */
export function appointmentMessage(
    i18n: I18nService | null | undefined,
    appointment: { clinic?: string; date: string; time?: string }
): string {
    const locale = LOCALES[i18n?.language() ?? 'en'];
    const params = {
        clinic: appointment.clinic?.trim(),
        date: readableDate(appointment.date, locale),
        time: readableTime(appointment.time, locale)
    };
    const text = params.clinic
        ? params.time
            ? 'Hello, your appointment at {clinic} is on {date} at {time}.'
            : 'Hello, your appointment at {clinic} is on {date}.'
        : params.time
            ? 'Hello, your appointment is on {date} at {time}.'
            : 'Hello, your appointment is on {date}.';
    return i18n ? i18n.t(text, params) : text.replace(/\{(\w+)\}/g, (_, key: keyof typeof params) => String(params[key] ?? ''));
}

function readableDate(date: string, locale: string): string {
    const [y, m, d] = date.split('-').map(Number);
    if (!y || !m || !d) return date;
    return new Date(y, m - 1, d).toLocaleDateString(locale, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
}

function readableTime(time: string | undefined, locale: string): string {
    const match = /^(\d{1,2}):(\d{2})/.exec(time ?? '');
    if (!match) return '';
    return new Date(2000, 0, 1, Number(match[1]), Number(match[2])).toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' });
}
