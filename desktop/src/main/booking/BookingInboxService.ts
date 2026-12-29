import type * as crypto from 'node:crypto';
import log from 'electron-log';
import type { HandleResult, MailboxHandler, MailboxItem } from '../cloud/MailboxReader';
import { openSealed } from '../cloud/mailboxSeal';
import { serverUnit, type Unit } from '../services/unit';

// Online booking on the desktop (#158). The patient's browser seals name,
// phone and reason to this clinic's X25519 key; the cloud stores only that
// ciphertext in the shared 48-hour mailbox. This service lists the clinic,
// publishes slots, opens booking requests locally and reports accept/decline.
//
// It talks to the cloud through ports wired in main/cloud/CloudLink.ts:
//   ClinicCloudTransport -> signed booking API requests (#154)
//   ClinicSealingKey     -> the X25519 key created at pairing (#154)
// and receives sealed requests from the shared MailboxReader (#155).

const BOOKING_TYPE = 'booking-request';
const REF_PATTERN = /^[0-9A-HJKMNP-TV-Z]{12}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
export interface CloudResponse {
    status: number;
    body: any;
}

export interface ClinicCloudTransport {
    /** Signed request to the booking API, e.g. `PUT /api/clinic/listing`. */
    send(method: 'GET' | 'PUT' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<CloudResponse>;
}

export interface ListingDetails {
    name: string;
    city: string;
    /** Where the clinic is, for patients who filter by place. A zero state clears it. */
    state?: number;
    district?: number;
    taluk?: number;
    specialty?: string;
    doctor?: string;
    address?: string;
    phone?: string;
    slug?: string;
    hours?: [string, string][][];
}

export interface ClinicSealingKey {
    clinicId(): string;
    /** Raw 32-byte X25519 public key, base64. */
    publicKeyRaw(): string;
    privateKey(): crypto.KeyObject;
}

export interface BookingRequestStore {
    saveAppointmentRequest(req: { id: string; patient_name: string; phone: string; date: string | null; time: string | null; reason: string; replaces: string | null }): unknown;
    getAppointmentRequest(id: string): { id: string; phone: string; replaces: string | null } | undefined;
    cancelAppointmentRequest(id: string, status?: 'cancelled' | 'moved'): unknown;
    updateAppointmentRequestStatus(id: string, status: string): unknown;
    /** Books the appointment and marks the request accepted in one transaction; a repeat does nothing. */
    acceptAppointmentRequest(id: string, slot: AppointmentSlot): unknown;
}

export interface AppointmentSlot {
    date: string;
    time: string;
}

export interface BookingRequest {
    ref: string;
    slotId: string | null;
    date: string | null;
    time: string | null;
    name: string;
    phone: string;
    reason: string;
    /** The visit this one is instead of. */
    replaces: string | null;
}

export type Decision = 'accepted' | 'declined';

export class BookingError extends Error {
    /** `status` is the answer's, when the service gave one this class does not name. */
    constructor(readonly code: string, message: string, readonly status?: number) {
        super(message);
    }
}

const text = (value: unknown, max: number) =>
    typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';

/** Validates the browser's payload (version 1) after it is opened. */
export function parseBookingPayload(plain: Buffer, clinicId: string): BookingRequest {
    const payload = JSON.parse(plain.toString('utf8'));
    if (!payload || payload.v !== 1) throw new Error('unsupported_payload');
    if (typeof payload.ref !== 'string' || !REF_PATTERN.test(payload.ref)) throw new Error('bad_ref');
    if (payload.clinicId !== clinicId) throw new Error('wrong_clinic');
    const slot = payload.slot;
    const hasSlot = slot && typeof slot === 'object';
    if (hasSlot && (!DATE_PATTERN.test(String(slot.date)) || !TIME_PATTERN.test(String(slot.time)))) throw new Error('bad_slot');
    if (hasSlot && payload.slotId !== `${slot.date}T${slot.time}`) throw new Error('bad_slot');
    const name = text(payload.name, 80);
    const phone = typeof payload.phone === 'string' ? payload.phone.replace(/\D/g, '') : '';
    if (!name || phone.length < 10 || phone.length > 15) throw new Error('bad_contact');
    return {
        ref: payload.ref,
        slotId: hasSlot ? payload.slotId : null,
        date: hasSlot ? slot.date : null,
        time: hasSlot ? slot.time : null,
        name,
        phone,
        reason: text(payload.reason, 300),
        replaces: typeof payload.replaces === 'string' && REF_PATTERN.test(payload.replaces) && payload.replaces !== payload.ref ? payload.replaces : null
    };
}

export interface CancelledVisit {
    ref: string;
    /** The number the patient gave, checked against the request's. */
    phone: string;
}

/** A patient's note that a visit is off, or null for any other payload. */
export function parseCancelNote(plain: Buffer, clinicId: string): CancelledVisit | null {
    const payload = JSON.parse(plain.toString('utf8'));
    if (payload?.kind !== 'cancel') return null;
    if (payload.v !== 1 || typeof payload.ref !== 'string' || !REF_PATTERN.test(payload.ref)) throw new Error('bad_ref');
    if (payload.clinicId !== clinicId) throw new Error('wrong_clinic');
    const phone = typeof payload.phone === 'string' ? payload.phone.replace(/\D/g, '') : '';
    if (phone.length < 10 || phone.length > 15) throw new Error('bad_contact');
    return { ref: payload.ref, phone };
}

export interface BookingInboxDeps {
    transport: ClinicCloudTransport;
    key: ClinicSealingKey;
    store: BookingRequestStore;
    /** Wraps each database step of a decision. `handle` is a step already. */
    unit?: Unit;
}

export class BookingInboxService implements MailboxHandler {
    constructor(private readonly deps: BookingInboxDeps) {}

    // ---- Listing and slots ----

    /**
     * Puts the clinic in the directory, or updates what its page says. Fields
     * left out stay as the cloud has them. Returns the page's address.
     */
    async enableListing(listing: ListingDetails): Promise<string | undefined> {
        const response = await this.deps.transport.send('PUT', '/api/clinic/listing', {
            ...listing,
            specialty: listing.specialty || undefined,
            slug: listing.slug || undefined,
            sealingPublicKey: this.deps.key.publicKeyRaw()
        });
        if (response.status === 409 && response.body?.error === 'slug_taken') {
            throw new BookingError('slug_taken', 'Another clinic already uses that page address. Choose a different one.');
        }
        if (response.status === 409 && response.body?.error === 'slug_limit') {
            throw new BookingError('slug_limit', 'This clinic has changed its page address too many times. Use an earlier one.');
        }
        await this.expectOk(response);
        return typeof response.body?.slug === 'string' ? response.body.slug : undefined;
    }

    async disableListing(): Promise<void> {
        await this.expectOk(await this.deps.transport.send('DELETE', '/api/clinic/listing'));
    }

    /** Replaces the open slots on `dates`; held and booked ones stay. */
    async publishSlots(dates: string[], slots: { date: string; time: string }[]): Promise<number> {
        const response = await this.expectOk(await this.deps.transport.send('PUT', '/api/clinic/slots', { dates, slots }));
        return Number(response.body?.published ?? 0);
    }

    async publishedSlots(from: string, to: string): Promise<{ slotId: string; date: string; time: string; state: string; ref?: string }[]> {
        const response = await this.expectOk(await this.deps.transport.send('GET', `/api/clinic/slots?from=${from}&to=${to}`));
        return response.body?.slots ?? [];
    }

    // ---- Inbox ----

    /** Opens and saves one `booking-request` item from the mailbox. */
    handle(item: MailboxItem): HandleResult {
        const clinicId = this.deps.key.clinicId();
        let request: BookingRequest | null = null;
        let cancelled: CancelledVisit | null;
        try {
            const plain = openSealed(item.sealed, this.deps.key.privateKey(), clinicId, BOOKING_TYPE);
            cancelled = parseCancelNote(plain, clinicId);
            if (!cancelled) request = parseBookingPayload(plain, clinicId);
        } catch (error) {
            // It will never open (wrong key, tampered, malformed), so drop it
            // rather than fetch it every 30 minutes until it expires.
            log.warn(`[Booking] Dropping unreadable mailbox item: ${(error as Error).message}`);
            return 'dropped';
        }
        try {
            if (cancelled) return this.calledOff(cancelled);
            if (request) {
                this.deps.store.saveAppointmentRequest({
                    id: request.ref,
                    patient_name: request.name,
                    phone: request.phone,
                    date: request.date,
                    time: request.time,
                    reason: request.reason,
                    replaces: request.replaces
                });
            }
            return 'saved';
        } catch (error) {
            // Not acknowledged, so the next fetch tries again.
            log.error('[Booking] Could not save a booking request', error);
            return 'retry';
        }
    }

    /**
     * A note that a visit is off counts only with the number it was booked
     * with: the reference alone travels in shared links.
     */
    private calledOff({ ref, phone }: CancelledVisit): HandleResult {
        const request = this.deps.store.getAppointmentRequest(ref);
        // The request is older mail that is not saved yet: come back to this.
        if (!request) return 'retry';
        if (request.phone !== phone) {
            log.warn('[Booking] Ignoring a cancellation that does not have the booking\'s phone number');
            return 'dropped';
        }
        this.deps.store.cancelAppointmentRequest(ref);
        return 'saved';
    }

    // ---- Accept / decline ----

    /**
     * Tells the cloud first (which books or releases the slot and updates the
     * patient's status page), then records the decision locally. An
     * acceptance with a slot books the appointment in the same local
     * transaction that marks the request accepted. A retried decision is
     * fine, and a retried acceptance the cloud already holds still books the
     * appointment once; a slot that lapsed and was taken is reported.
     */
    async decide(ref: string, decision: Decision, slot?: AppointmentSlot): Promise<void> {
        if (!REF_PATTERN.test(ref)) throw new BookingError('bad_ref', 'Not an online booking reference.');
        // The confirmed time goes with an acceptance, so the patient's page shows
        // it, including a time set for a call-back.
        const visit = decision === 'accepted' && slot ? { visit: { date: slot.date, time: slot.time } } : {};
        // A change of time lets the old visit go, when it was the same person's.
        const replaces = decision === 'accepted' ? await this.unit(() => this.replacedBy(ref)) : null;
        const response = await this.deps.transport.send('POST', `/api/clinic/bookings/${ref}/decision`, { decision, ...visit, ...(replaces && { replaces }) });
        if (response.status === 409 && response.body?.error === 'already_decided') {
            const status = String(response.body?.status || '').toLowerCase();
            if (status === 'accepted' && decision === 'accepted' && slot) {
                // An earlier acceptance reached the cloud but not this computer.
                await this.unit(() => this.accept(ref, slot, replaces));
                return;
            }
            if (status === 'accepted' || status === 'declined') {
                await this.unit(() => this.deps.store.updateAppointmentRequestStatus(ref, status === 'declined' ? 'rejected' : status));
            }
            if (status === 'cancelled') await this.unit(() => this.deps.store.cancelAppointmentRequest(ref));
            throw new BookingError('already_decided', `This request was already ${status || 'decided'}.`);
        }
        if (response.status === 409 && response.body?.error === 'slot_lost') {
            throw new BookingError('slot_lost', 'The request expired and the slot was taken by someone else.');
        }
        if (response.status === 409 && response.body?.error === 'slot_taken') {
            throw new BookingError('slot_taken', 'Another patient has asked for that time. Pick a different one.');
        }
        if (response.status === 404) {
            // Expired after 48 hours: the patient can no longer see a status.
            throw new BookingError('expired', 'This request has expired online. Call the patient directly.');
        }
        await this.expectOk(response);
        await this.unit(() => {
            if (decision === 'accepted' && slot) this.accept(ref, slot, replaces);
            // The renderer already uses `rejected` for a declined request.
            else this.deps.store.updateAppointmentRequestStatus(ref, decision === 'declined' ? 'rejected' : 'accepted');
        });
    }

    private replacedBy(ref: string): string | null {
        const request = this.deps.store.getAppointmentRequest(ref);
        const old = request?.replaces ? this.deps.store.getAppointmentRequest(request.replaces) : undefined;
        return old && old.phone === request!.phone ? old.id : null;
    }

    private accept(ref: string, slot: AppointmentSlot, replaces: string | null): void {
        this.deps.store.acceptAppointmentRequest(ref, slot);
        if (replaces) this.deps.store.cancelAppointmentRequest(replaces, 'moved');
    }

    private unit<T>(work: () => T): Promise<T> {
        return (this.deps.unit ?? serverUnit)(work);
    }

    private async expectOk(response: CloudResponse): Promise<CloudResponse> {
        if (response.status >= 200 && response.status < 300) return response;
        const code = String(response.body?.error || `http_${response.status}`);
        throw new BookingError(code, `Online booking request failed (${code}).`, response.status);
    }
}
