import { sha256Hex } from './booking';

export interface OpenSlot {
    slotId: string;
    date: string;
    time: string;
}

export interface ClinicDetails {
    clinicId: string;
    /** The clinic's own address on this site. */
    slug: string;
    name: string;
    city: string;
    specialty: string;
    doctor?: string;
    address?: string;
    phone?: string;
    /** Monday first: seven days of `[from, to]` pairs. */
    hours?: [string, string][][];
    /** Local Government Directory codes, once the clinic has chosen its area. */
    state?: number;
    district?: number;
    taluk?: number;
}

export interface ClinicSummary extends ClinicDetails {
    online: boolean;
    sealingPublicKey: string;
    /** The next few open times. */
    next: OpenSlot[];
}

export type BookingStatus = 'Requested' | 'Accepted' | 'Declined' | 'Cancelled';

export class ApiError extends Error {
    constructor(readonly status: number, readonly code: string, readonly body: Record<string, unknown> = {}) {
        super(code);
    }
}

export async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
    let response: Response;
    try {
        // Only the login routes carry the session cookie (lib/account.ts).
        response = await fetch(path, { credentials: 'omit', ...init });
    } catch {
        throw new ApiError(0, 'offline');
    }
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new ApiError(response.status, typeof body?.error === 'string' ? body.error : 'unknown', body && typeof body === 'object' ? body : {});
    return body as T;
}

export async function listClinics(): Promise<ClinicSummary[]> {
    return (await call<{ clinics: ClinicSummary[] }>('/api/clinics')).clinics;
}

export async function findClinic(slug: string): Promise<ClinicSummary> {
    return (await call<{ clinic: ClinicSummary }>(`/api/clinics/${encodeURIComponent(slug)}`)).clinic;
}

export async function listSlots(clinicId: string): Promise<OpenSlot[]> {
    return (await call<{ slots: OpenSlot[] }>(`/api/slots/${encodeURIComponent(clinicId)}`)).slots;
}

export interface BookRequest {
    clinicId: string;
    ref: string;
    slotId: string | null;
    phoneDigest: string;
    sealed: string;
    /** The clinic key `sealed` was sealed to; the API answers clinic_key_changed if it is no longer current. */
    sealedTo: string;
}

export async function submitBooking(request: BookRequest): Promise<{ ref: string; status: BookingStatus }> {
    const body = JSON.stringify(request);
    return call('/api/book', {
        method: 'POST',
        // Signed in, the visit is kept in that account's history.
        credentials: 'same-origin',
        headers: {
            'content-type': 'application/json',
            // CloudFront signs requests to the API with origin access control,
            // which needs the body hash from the caller for a POST.
            'x-amz-content-sha256': await sha256Hex(body)
        },
        body
    });
}

/** A POST with the body hash CloudFront needs to sign it. */
export async function post<T>(path: string, data: unknown, headers: Record<string, string> = {}, method = 'POST'): Promise<T> {
    const body = JSON.stringify(data);
    return call(path, { method, headers: { 'content-type': 'application/json', 'x-amz-content-sha256': await sha256Hex(body), ...headers }, body });
}

/** A clinic someone sent in and we have checked. It takes calls, not bookings. */
export interface Listing {
    id: string;
    name: string;
    specialty: string;
    address: string;
    phone: string;
    pin?: string;
    state: number;
    district: number;
    taluk?: number;
    claimed?: boolean;
    checkedAt?: number;
}

export interface NewListing {
    name: string;
    specialty: string;
    address: string;
    phone: string;
    pin: string;
    state: number;
    district: number;
    taluk?: number;
}

export async function listDirectory(area: string): Promise<{ listings: Listing[]; more: boolean }> {
    return call(`/api/directory/${area}`);
}

export async function findListing(id: string): Promise<Listing> {
    return (await call<{ listing: Listing }>(`/api/listings/${encodeURIComponent(id)}`)).listing;
}

export async function reviewRequest<T>(path: string, token: string | null, method = 'GET', data?: unknown): Promise<T> {
    const headers: Record<string, string> = token ? { 'x-ops-token': token } : {};
    return data === undefined ? call(`/api/review${path}`, { method, headers }) : post(`/api/review${path}`, data, headers, method);
}

export interface Visit {
    ref: string;
    status: BookingStatus;
    clinicName: string | null;
    clinic: (ClinicDetails & { sealingPublicKey?: string }) | null;
    /** The time asked for, or the one the clinic gave. Null while a call-back has none. */
    slot: { date: string; time: string } | null;
    requestedAt: number;
    decidedAt: number | null;
}

export async function bookingStatus(ref: string): Promise<Visit> {
    return call(`/api/booking/${encodeURIComponent(ref)}`);
}

/**
 * Calls a visit off, with the number it was booked with. `sealed` tells the
 * clinic which one, in words only it can open.
 */
export async function cancelBooking(ref: string, sealed: string, sealedTo: string, phoneDigest: string): Promise<void> {
    const body = JSON.stringify({ sealed, sealedTo, phoneDigest });
    await call(`/api/booking/${encodeURIComponent(ref)}/cancel`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-amz-content-sha256': await sha256Hex(body) },
        body
    });
}
