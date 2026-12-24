import type { I18nService, Language } from '../../i18n/i18n.service';

const LOCALES: Record<Language, string> = { en: 'en-IN', ta: 'ta-IN', hi: 'hi-IN' };

/**
 * A stored mobile as WhatsApp wants it: digits with the country code, no "+".
 * A bare ten-digit number is Indian. Anything that cannot be read as one
 * number gives null, so no button is offered for it.
 */
export function whatsappNumber(raw: string | null | undefined): string | null {
    const text = String(raw ?? '').trim();
    if (!text || /[^\d+\s().-]/.test(text)) return null;
    const digits = text.replace(/\D/g, '');
    if (text.startsWith('+')) return digits.length >= 8 && digits.length <= 15 ? digits : null;
    const local = digits.length === 11 && digits.startsWith('0') ? digits.slice(1) : digits;
    if (/^[6-9]\d{9}$/.test(local)) return `91${local}`;
    return /^91[6-9]\d{9}$/.test(digits) ? digits : null;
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
