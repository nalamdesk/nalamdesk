// Optional login, with Google or with a code sent to a mobile number, then the
// visits kept for that account. The session is an HttpOnly cookie. To show who
// is logged in, this browser alone keeps the mobile number (also filled in when
// cancelling) or the name and email from Google; the server has neither.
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
const PROFILE_KEY = 'nalambook-profile';
const SAME_ORIGIN = { credentials: 'same-origin' } as const;

export function loginNumber(): string | null {
    try {
        return localStorage.getItem(KEY);
    } catch {
        return null;
    }
}

export interface GoogleProfile { name?: string; email?: string }

/** Who signed in with Google, if this browser saw it happen. */
export function googleProfile(): GoogleProfile | null {
    try {
        return JSON.parse(localStorage.getItem(PROFILE_KEY) ?? 'null') as GoogleProfile | null;
    } catch {
        return null;
    }
}

/** The name and email inside Google's token. For display only: the server verifies the token. */
function profileOf(credential: string): GoogleProfile {
    try {
        const bytes = Uint8Array.from(atob(credential.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
        const { name, email } = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
        return { ...(typeof name === 'string' ? { name } : {}), ...(typeof email === 'string' ? { email } : {}) };
    } catch {
        return {};
    }
}

function store(key: string, value: string | null): void {
    try {
        if (value) localStorage.setItem(key, value);
        else localStorage.removeItem(key);
    } catch {
        // Blocked storage: the cookie still works.
    }
}

/** At most one of the two; neither once logged out. */
function remember(number: string | null, google: GoogleProfile | null = null): void {
    store(KEY, number);
    store(PROFILE_KEY, google && JSON.stringify(google));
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

/** The ways to sign in that this site offers. */
export interface LoginOptions {
    /** Google's client ID for this site, and the nonce to sign in with. */
    google?: string;
    nonce?: string;
    /** How a code reaches a mobile number. */
    phone?: CodeChannel;
}

// Sets the cookie that the nonce is checked against.
export const loginOptions = () => call<LoginOptions>('/api/login/options', SAME_ORIGIN);

/** `credential` is the ID token Google gave the page. */
export async function logInWithGoogle(credential: string, refs: string[]): Promise<void> {
    await send('/api/login/google', { credential, refs });
    remember(null, profileOf(credential));
}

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
