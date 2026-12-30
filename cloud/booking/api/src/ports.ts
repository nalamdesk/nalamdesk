// The booking API's collaborators. The stores are this stack's own DynamoDB
// tables (src/dynamo.ts, with in-memory twins in src/memory.ts). The rest
// come from cloud/shared and work on Core resources:
//   DeviceAuthenticator -> #154 (the Core devices and nonces tables)
//   Mailbox, Doorbell   -> #155 (DynamoMailbox and IotDoorbell)

/** Verifies the X-ND-* signature headers, timestamp window, nonce replay and device status (cloud/shared). */
export type { DesktopRequest, DeviceAuthenticator, DeviceAuthResult } from '@nalamdesk/cloud-shared';

export type MailboxItemType = 'abdm-callback' | 'abdm-data-push' | 'booking-request';

export interface MailboxItem {
    clinicId: string;
    type: MailboxItemType;
    /** Sealed envelope; the cloud cannot open it. */
    sealed: string;
}

export interface Mailbox {
    /** Stores a sealed item for up to 48 hours; resolves with its item ID. */
    put(item: MailboxItem): Promise<string>;
    /** Deletes items this API stored but must not deliver. */
    remove(clinicId: string, itemIds: string[]): Promise<void>;
}

/** Status of a paired desktop in the Core devices table (#154), read consistently. */
export interface ActiveDevices {
    /** True while the device is the clinic's active, unrevoked computer. */
    isActive(deviceId: string, clinicId: string): Promise<boolean>;
}

export interface Doorbell {
    /** Publishes an empty "you have mail" message to the clinic's topic. */
    ring(clinicId: string): Promise<void>;
}

// ---- This stack's own tables ----

export interface ClinicListing {
    name: string;
    city: string;
    specialty: string;
    /** Clinic's X25519 sealing key, raw 32 bytes, base64. */
    sealingPublicKey: string;
    /** The paired desktop that published the listing and holds the private key. */
    deviceId: string;
    /** The clinic's own address on the site, `/<slug>`. */
    slug?: string;
    // What patients see on the clinic's page. All optional: an empty string clears one.
    doctor?: string;
    address?: string;
    phone?: string;
    /** Opening hours, Monday first: seven days of `[from, to]` pairs. */
    hours?: [string, string][][];
    // Where the clinic is, as Local Government Directory codes (places.ts).
    // A zero clears them; older desktops send none.
    state?: number;
    district?: number;
    taluk?: number;
}

export interface Clinic extends ClinicListing {
    clinicId: string;
    /** Every slug this clinic has claimed; old ones keep working so printed posters do. */
    slugs?: string[];
    listed: boolean;
    /** Set from IoT Core connection events once #155 lands. */
    online: boolean;
    /** Last signed request from the clinic's desktop, epoch ms. */
    lastSeenAt: number;
}

export type SlugClaim = 'claimed' | 'taken' | 'limit';

export interface ClinicStore {
    get(clinicId: string): Promise<Clinic | null>;
    /** Every listed clinic. The directory is small, so filtering happens in the app. */
    listListed(): Promise<Clinic[]>;
    /** Optional fields left out of `listing` keep their stored values. */
    upsertListing(clinicId: string, listing: ClinicListing, nowMs: number): Promise<void>;
    /**
     * Takes a slug and adds it to the clinic's `slugs` in one conditional
     * write, so listings sent at the same moment cannot pass the cap of `max`.
     */
    claimSlug(slug: string, clinicId: string, max: number): Promise<SlugClaim>;
    /** The clinic that claimed `slug`. */
    slugOwner(slug: string): Promise<string | null>;
    unlist(clinicId: string, nowMs: number): Promise<void>;
    touch(clinicId: string, nowMs: number): Promise<void>;
    setPresence(clinicId: string, online: boolean, atMs: number): Promise<void>;
}

export type SlotState = 'available' | 'held' | 'booked';

export interface Slot {
    clinicId: string;
    /** `YYYY-MM-DDTHH:MM`, derived from date and time, so a republish keeps holds. */
    slotId: string;
    date: string;
    time: string;
    state: SlotState;
    /** Booking reference holding or owning the slot. */
    ref?: string;
    /** A hold past this time reads as available again. */
    heldUntil?: number;
}

export interface SlotStore {
    get(clinicId: string, slotId: string): Promise<Slot | null>;
    listBetween(clinicId: string, fromDate: string, toDate: string): Promise<Slot[]>;
    /**
     * Replaces the open slots on the given dates. Held and booked slots are
     * kept even when they are missing from the new list.
     */
    publish(clinicId: string, dates: string[], slots: { date: string; time: string }[], nowMs: number): Promise<void>;
    /**
     * Conditional write: succeeds only if the slot is available or its hold
     * has lapsed. Exactly one of two concurrent holds wins.
     */
    hold(clinicId: string, slotId: string, ref: string, untilMs: number, nowMs: number): Promise<boolean>;
    /** Held by `ref` -> booked. */
    book(clinicId: string, slotId: string, ref: string): Promise<boolean>;
    /** Held or booked by `ref` -> available. */
    release(clinicId: string, slotId: string, ref: string): Promise<boolean>;
}

export type BookingStatus = 'requested' | 'accepted' | 'declined' | 'cancelled';

export interface Booking {
    ref: string;
    clinicId: string;
    slotId: string | null;
    status: BookingStatus;
    /**
     * HMAC of the browser's phone digest under a server pepper; never the number.
     * A confirmed visit keeps it, so only that number can cancel; a decline or a
     * cancellation drops it.
     */
    phoneKey?: string;
    /** Set only when the number has a login, so later changes reach its history. */
    /** The patient account whose history holds this booking. */
    accountId?: string;
    /** Attempts to cancel with a phone number, right or wrong. */
    cancelTries?: number;
    createdAt: number;
    decidedAt?: number;
    /** The confirmed date and time, once the clinic accepts. Never a name, phone or reason. */
    visit?: { date: string; time: string };
    /** Epoch ms; the record reads as gone afterwards and DynamoDB TTL removes it. */
    expiresAt: number;
}

export interface Decided {
    decidedAt: number;
    expiresAt: number;
    visit?: { date: string; time: string };
}

export interface BookingStore {
    /** Conditional create; false if the reference is already taken. */
    create(booking: Booking): Promise<boolean>;
    get(ref: string): Promise<Booking | null>;
    delete(ref: string): Promise<void>;
    /** Requests still waiting for this phone at this clinic. */
    countOpen(clinicId: string, phoneKey: string, nowMs: number): Promise<number>;
    /** requested -> accepted/declined; false if it was already decided. */
    decide(ref: string, status: 'accepted' | 'declined', outcome: Decided): Promise<boolean>;
    /** requested or accepted -> cancelled; false if it was declined or already cancelled. */
    cancel(ref: string, outcome: Pick<Decided, 'decidedAt' | 'expiresAt'>): Promise<boolean>;
    /** Counts one attempt to cancel; false once `max` have been made. */
    takeCancelTry(ref: string, max: number): Promise<boolean>;
    /** Ties an existing booking to a login's history. */
    /** Moves the booking from `from` (its account when read) to `accountId`; false if another claim got there first. */
    link(ref: string, accountId: string, from: string | undefined): Promise<boolean>;
}

// ---- Optional patient login ----

/** One visit kept for a patient who logged in. Never a name or reason. */
export interface AccountVisit {
    ref: string;
    clinicId: string;
    clinicName: string;
    slug: string;
    date?: string;
    time?: string;
    status: BookingStatus;
    requestedAt: number;
}

export interface Session {
    accountId: string;
    expiresAt: number;
}

/**
 * An account has its own random ID, which its visits and sessions hang off. Each
 * way of signing in is an identity: an HMAC of the provider and its subject that
 * points to the account. No number, email or provider ID is stored.
 */
export interface AccountStore {
    /** False while a code sent after `notSince` is still waiting. */
    putCode(identity: string, codeHash: string, nowMs: number, notSince: number, expiresAt: number): Promise<boolean>;
    /** Counts one try at the waiting code and returns its hash; null when there is none or `max` tries are used. */
    takeCodeTry(identity: string, max: number, nowMs: number): Promise<string | null>;
    /** Uses up the code; false if it was already used. */
    useCode(identity: string, codeHash: string): Promise<boolean>;
    deleteCode(identity: string): Promise<void>;
    /** The account this identity signs in to, or null. */
    accountOf(identity: string): Promise<string | null>;
    /** The identity's account, else a new one under `newAccountId`. */
    signIn(identity: string, newAccountId: string, nowMs: number): Promise<string>;
    hasAccount(accountId: string): Promise<boolean>;
    /** Removes the account, its identities and every visit kept for it. */
    deleteAccount(accountId: string): Promise<void>;
    putSession(tokenHash: string, session: Session): Promise<void>;
    session(tokenHash: string): Promise<Session | null>;
    deleteSession(tokenHash: string): Promise<void>;
    putVisit(accountId: string, visit: AccountVisit): Promise<void>;
    /** Changes a kept visit; does nothing when it is not kept. */
    updateVisit(accountId: string, ref: string, change: Partial<Pick<AccountVisit, 'status' | 'date' | 'time'>>): Promise<void>;
    visits(accountId: string): Promise<AccountVisit[]>;
    /** Counts one more against `key`; false once `max` have been made. */
    count(key: string, max: number, expiresAt: number): Promise<boolean>;
}

/** Sends one SMS to an Indian mobile number (ten digits). */
export interface CodeSender {
    /** How the code reaches the patient; SMS when not said. */
    readonly channel?: 'sms' | 'whatsapp';
    send(number: string, code: string): Promise<void>;
}

// ---- The clinic directory: listings people send in, checked before they show ----

export interface Listing {
    id: string;
    kind: 'listing';
    status: 'new' | 'published';
    name: string;
    specialty: string;
    address: string;
    phone: string;
    pin?: string;
    state: number;
    district: number;
    taluk?: number;
    /** Set only while it waits for review; removed when it is published. */
    sender?: { phone: string; worksThere: boolean };
    sentAt: number;
    publishedAt?: number;
    /** A claim by the clinic was confirmed. */
    claimed?: boolean;
}

export const REPORT_REASONS = ['phone', 'address', 'closed', 'duplicate', 'remove'] as const;
export const CLAIM_ROLES = ['Doctor', 'Owner', 'Front desk'] as const;

export interface Report {
    id: string;
    kind: 'report';
    listingId: string;
    reason: (typeof REPORT_REASONS)[number];
    note?: string;
    sentAt: number;
}

export interface Claim {
    id: string;
    kind: 'claim';
    listingId: string;
    name: string;
    role: (typeof CLAIM_ROLES)[number];
    phone: string;
    sentAt: number;
}

export type DirectoryItem = Listing | Report | Claim;
export type QueueKind = DirectoryItem['kind'];

export interface DirectoryStore {
    get(id: string): Promise<DirectoryItem | null>;
    /** Writes the whole item. New listings, reports and claims wait in the review queue. */
    put(item: DirectoryItem): Promise<void>;
    delete(id: string): Promise<void>;
    /** Everything waiting for review, oldest first. */
    queue(limit: number): Promise<DirectoryItem[]>;
    /** Published listings whose area starts with `prefix` (places.ts `areaPrefix`). */
    published(prefix: string, limit: number): Promise<Listing[]>;
    /** Counts one more against `key` for the day; false once `max` have been made. */
    count(key: string, max: number, expiresAt: number): Promise<boolean>;
}
