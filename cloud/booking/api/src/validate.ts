// Input checks for the public and clinic routes. Patient fields never reach
// these: the browser sends only a sealed envelope, which is checked for shape
// and size, never opened.

/** Crockford base32, 12 characters (60 bits). The browser picks it so it can be sealed inside the request. */
export const BOOKING_REF = /^[0-9A-HJKMNP-TV-Z]{12}$/;
export const CLINIC_ID = /^[A-Za-z0-9_-]{1,64}$/;
export const DATE = /^\d{4}-\d{2}-\d{2}$/;
export const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
/** Lowercase hex SHA-256 of the normalised phone number, computed in the browser. */
export const PHONE_DIGEST = /^[0-9a-f]{64}$/;

/** An Indian mobile number as typed (`+91 98765 43210`, `098765…`) as its ten digits, else null. */
export function indianMobile(value: unknown): string | null {
    if (typeof value !== 'string' || value.length > 20 || !/^[+]?[0-9 ()-]+$/.test(value)) return null;
    let digits = value.replace(/\D/g, '');
    if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
    else if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
    return /^[6-9][0-9]{9}$/.test(digits) ? digits : null;
}

export const LIMITS = {
    sealedChars: 8 * 1024,
    ciphertextBytes: 4 * 1024,
    bookBodyBytes: 12 * 1024,
    clinicBodyBytes: 64 * 1024,
    textField: 80,
    addressField: 200,
    publishDays: 14,
    slotsPerDay: 96,
    /** Phone numbers that may be tried against one visit before it must be cancelled by phone. */
    cancelTries: 10
};

function base64Bytes(value: unknown): number {
    if (typeof value !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return -1;
    return Buffer.from(value, 'base64').length;
}

/**
 * The mailbox envelope from cloud/relay/src/seal.ts, base64 of
 * `{v, epk, salt, iv, ct, tag}`. Only lengths are checked.
 */
export function isSealedEnvelope(sealed: unknown): sealed is string {
    if (typeof sealed !== 'string' || sealed.length === 0 || sealed.length > LIMITS.sealedChars) return false;
    let envelope: Record<string, unknown>;
    try {
        envelope = JSON.parse(Buffer.from(sealed, 'base64').toString('utf8'));
    } catch {
        return false;
    }
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return false;
    if (envelope.v !== 1) return false;
    const ct = base64Bytes(envelope.ct);
    return base64Bytes(envelope.epk) === 32
        && base64Bytes(envelope.salt) === 16
        && base64Bytes(envelope.iv) === 12
        && base64Bytes(envelope.tag) === 16
        && ct > 0 && ct <= LIMITS.ciphertextBytes;
}

export function isX25519PublicKey(value: unknown): value is string {
    return base64Bytes(value) === 32;
}

export function isCalendarDate(value: unknown): value is string {
    if (typeof value !== 'string' || !DATE.test(value)) return false;
    const parsed = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function cleanText(value: unknown, max = LIMITS.textField): string | null {
    if (typeof value !== 'string') return null;
    const trimmed = value.replace(/\s+/g, ' ').trim();
    return trimmed.length > 0 && trimmed.length <= max ? trimmed : null;
}

/** Lowercase words and dashes, 3 to 40 characters. */
export const SLUG = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/;
/** Paths the site and API use themselves. */
export const RESERVED_SLUGS = new Set(['api', 'assets', 'booking', 'visits', 'privacy', 'terms', 'about', 'help', 'clinic', 'clinics', 'login', 'admin', 'review', 'nalamdesk', 'nalambook']);
export const MAX_SLUGS = 5;
const PHONE = /^[+]?[0-9 ()-]{6,20}$/;

/** A clinic name as a slug, or null when too little of it is in Latin letters. */
export function slugify(name: string): string | null {
    const slug = name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
        .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 37).replace(/-+$/, '');
    return SLUG.test(slug) ? slug : null;
}

/**
 * An optional listing field: undefined when not sent (keep what is stored),
 * '' to clear it, the cleaned text, or null when it is not acceptable.
 */
export function optionalText(value: unknown, max: number): string | null | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value === 'string' && value.trim() === '') return '';
    return cleanText(value, max);
}

export function optionalPhone(value: unknown): string | null | undefined {
    const text = optionalText(value, 20);
    return text && !PHONE.test(text) ? null : text;
}

/** Seven days, Monday first, of up to four `[from, to]` pairs. */
export function optionalHours(value: unknown): [string, string][][] | null | undefined {
    if (value === undefined || value === null) return undefined;
    const valid = Array.isArray(value) && value.length === 7 && value.every((day) => Array.isArray(day) && day.length <= 4
        && day.every((pair) => Array.isArray(pair) && pair.length === 2
            && pair.every((time) => typeof time === 'string' && TIME.test(time)) && pair[0] < pair[1]));
    return valid ? (value as [string, string][][]) : null;
}

export function slotIdOf(date: string, time: string): string {
    return `${date}T${time}`;
}

export function addDays(date: string, days: number): string {
    const d = new Date(`${date}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
}
