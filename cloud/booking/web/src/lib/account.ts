// Optional login: a code by SMS or WhatsApp, then the visits kept for that number. The
// session is an HttpOnly cookie; this browser only remembers the number, to
// show it and to fill it in when cancelling.
import { ApiError, call, post, type BookingStatus } from './api';
import { sha256Hex } from './booking';

export interface KeptVisit {
    ref: string;
    clinicName: string;
    slug: string;
    date?: string;
    time?: string;
    status: BookingStatus;
    requestedAt: number;
}

const KEY = 'nalambook-login';
const SAME_ORIGIN = { credentials: 'same-origin' } as const;

export function loginNumber(): string | null {
    try {
        return localStorage.getItem(KEY);
    } catch {
        return null;
    }
}

function remember(number: string | null): void {
    try {
        if (number) localStorage.setItem(KEY, number);
        else localStorage.removeItem(KEY);
    } catch {
        // Blocked storage: the cookie still works.
    }
}

/** `9876543210` -> `98765 43210`. */
export const spacedNumber = (number: string) => `${number.slice(0, 5)} ${number.slice(5)}`;

export type Account =
    /** Login is not offered here, or could not be checked. */
    | { state: 'off' }
    | { state: 'out' }
    | { state: 'in'; visits: KeptVisit[] };

export async function account(): Promise<Account> {
    try {
        const { visits } = await call<{ visits: KeptVisit[] }>('/api/me', SAME_ORIGIN);
        return Array.isArray(visits) ? { state: 'in', visits } : { state: 'off' };
    } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 401) return { state: 'off' };
        remember(null);
        return { state: 'out' };
    }
}

export type CodeChannel = 'sms' | 'whatsapp';

/** Sends a code, and says how it went. */
export async function requestCode(number: string): Promise<CodeChannel> {
    const sent = (await post('/api/login/code', { phone: number })) as { channel?: string } | undefined;
    return sent?.channel === 'whatsapp' ? 'whatsapp' : 'sms';
}

/** `refs` are this device's visits, so those booked with the number come along. */
export async function logIn(number: string, code: string, refs: string[]): Promise<void> {
    const body = JSON.stringify({ phone: number, code, refs });
    await call('/api/login', { method: 'POST', body, headers: await postHeaders(body), ...SAME_ORIGIN });
    remember(number);
}

async function send(path: string, data: unknown): Promise<void> {
    const body = JSON.stringify(data);
    await call(path, { method: 'POST', body, headers: await postHeaders(body), ...SAME_ORIGIN });
    remember(null);
}

// CloudFront signs requests to the API, which needs the body hash from the caller.
const postHeaders = async (body: string) => ({ 'content-type': 'application/json', 'x-amz-content-sha256': await sha256Hex(body) });

export const logOut = () => send('/api/logout', {});
export const deleteHistory = () => send('/api/me/delete', { confirm: true });
