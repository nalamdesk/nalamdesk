// In-memory stores with the same conditional-write rules as src/dynamo.ts.
// Used by the tests and the local dev server.
import { isQueued, listingKey } from './directoryKeys.js';
import type { AccountStore, AccountVisit, Session, Booking, BookingStore, Clinic, ClinicListing, ClinicStore, Decided, Slot, SlotStore, SlugClaim, DirectoryItem, DirectoryStore, Listing } from './ports.js';
import { slotIdOf } from './validate.js';

const withoutUndefined = <T extends object>(value: T) =>
    Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;

export class MemoryClinicStore implements ClinicStore {
    readonly rows = new Map<string, Clinic>();
    readonly slugs = new Map<string, string>();

    async get(clinicId: string) {
        const row = this.rows.get(clinicId);
        return row ? { ...row } : null;
    }

    async listListed() {
        return [...this.rows.values()].filter((row) => row.listed).map((row) => ({ ...row }));
    }

    async upsertListing(clinicId: string, listing: ClinicListing, nowMs: number) {
        const existing = this.rows.get(clinicId);
        this.rows.set(clinicId, {
            ...existing,
            clinicId,
            ...withoutUndefined(listing),
            listed: true,
            online: existing?.online ?? false,
            lastSeenAt: nowMs
        });
    }

    async claimSlug(slug: string, clinicId: string, max: number): Promise<SlugClaim> {
        const owner = this.slugs.get(slug);
        if (owner && owner !== clinicId) return 'taken';
        const row = this.rows.get(clinicId)
            ?? { clinicId, name: '', city: '', specialty: '', sealingPublicKey: '', deviceId: '', listed: false, online: false, lastSeenAt: 0 };
        const claimed = row.slugs ?? [];
        if (!claimed.includes(slug)) {
            if (claimed.length >= max) return 'limit';
            this.rows.set(clinicId, { ...row, slugs: [...claimed, slug] });
        }
        this.slugs.set(slug, clinicId);
        return 'claimed';
    }

    async slugOwner(slug: string) {
        return this.slugs.get(slug) ?? null;
    }

    async unlist(clinicId: string, nowMs: number) {
        const existing = this.rows.get(clinicId);
        if (existing) this.rows.set(clinicId, { ...existing, listed: false, lastSeenAt: nowMs });
    }

    async touch(clinicId: string, nowMs: number) {
        const existing = this.rows.get(clinicId);
        if (existing) existing.lastSeenAt = Math.max(existing.lastSeenAt, nowMs);
    }

    async setPresence(clinicId: string, online: boolean, atMs: number) {
        const existing = this.rows.get(clinicId);
        if (existing) {
            existing.online = online;
            existing.lastSeenAt = Math.max(existing.lastSeenAt, atMs);
        }
    }
}

export class MemorySlotStore implements SlotStore {
    readonly rows = new Map<string, Slot>();

    private key(clinicId: string, slotId: string) {
        return `${clinicId}|${slotId}`;
    }

    async get(clinicId: string, slotId: string) {
        const row = this.rows.get(this.key(clinicId, slotId));
        return row ? { ...row } : null;
    }

    async listBetween(clinicId: string, fromDate: string, toDate: string) {
        return [...this.rows.values()]
            .filter((row) => row.clinicId === clinicId && row.date >= fromDate && row.date <= toDate)
            .map((row) => ({ ...row }));
    }

    async publish(clinicId: string, dates: string[], slots: { date: string; time: string }[], nowMs: number) {
        const wanted = new Set(slots.map((s) => slotIdOf(s.date, s.time)));
        for (const [key, row] of this.rows) {
            if (row.clinicId !== clinicId || !dates.includes(row.date) || wanted.has(row.slotId)) continue;
            const lapsed = row.state === 'held' && (row.heldUntil ?? 0) <= nowMs;
            if (row.state === 'available' || lapsed) this.rows.delete(key);
        }
        for (const s of slots) {
            const slotId = slotIdOf(s.date, s.time);
            const key = this.key(clinicId, slotId);
            if (!this.rows.has(key)) this.rows.set(key, { clinicId, slotId, date: s.date, time: s.time, state: 'available' });
        }
    }

    async hold(clinicId: string, slotId: string, ref: string, untilMs: number, nowMs: number) {
        const row = this.rows.get(this.key(clinicId, slotId));
        if (!row) return false;
        const free = row.state === 'available' || (row.state === 'held' && (row.heldUntil ?? 0) <= nowMs);
        if (!free) return false;
        Object.assign(row, { state: 'held', ref, heldUntil: untilMs });
        return true;
    }

    async book(clinicId: string, slotId: string, ref: string) {
        const row = this.rows.get(this.key(clinicId, slotId));
        if (!row || row.state !== 'held' || row.ref !== ref) return false;
        row.state = 'booked';
        delete row.heldUntil;
        return true;
    }

    async release(clinicId: string, slotId: string, ref: string) {
        const row = this.rows.get(this.key(clinicId, slotId));
        if (!row || row.state === 'available' || row.ref !== ref) return false;
        row.state = 'available';
        delete row.ref;
        delete row.heldUntil;
        return true;
    }
}

export class MemoryBookingStore implements BookingStore {
    readonly rows = new Map<string, Booking>();

    async create(booking: Booking) {
        if (this.rows.has(booking.ref)) return false;
        this.rows.set(booking.ref, { ...booking });
        return true;
    }

    async get(ref: string) {
        const row = this.rows.get(ref);
        return row ? { ...row } : null;
    }

    async delete(ref: string) {
        this.rows.delete(ref);
    }

    async countOpen(clinicId: string, phoneKey: string, nowMs: number) {
        let open = 0;
        for (const row of this.rows.values()) {
            if (row.clinicId === clinicId && row.phoneKey === phoneKey && row.status === 'requested' && row.expiresAt > nowMs) open++;
        }
        return open;
    }

    async decide(ref: string, status: 'accepted' | 'declined', outcome: Decided) {
        const row = this.rows.get(ref);
        if (!row || row.status !== 'requested') return false;
        Object.assign(row, withoutUndefined(outcome));
        row.status = status;
        if (status === 'declined') delete row.phoneKey;
        return true;
    }

    async cancel(ref: string, outcome: Pick<Decided, 'decidedAt' | 'expiresAt'>) {
        const row = this.rows.get(ref);
        if (!row || (row.status !== 'requested' && row.status !== 'accepted')) return false;
        Object.assign(row, outcome, { status: 'cancelled' });
        delete row.phoneKey;
        return true;
    }

    async takeCancelTry(ref: string, max: number) {
        const row = this.rows.get(ref);
        if (!row || (row.cancelTries ?? 0) >= max) return false;
        row.cancelTries = (row.cancelTries ?? 0) + 1;
        return true;
    }

    async link(ref: string, accountId: string, from: string | undefined) {
        const row = this.rows.get(ref);
        if (!row || row.accountId !== from) return false;
        row.accountId = accountId;
        return true;
    }
}

export class MemoryAccountStore implements AccountStore {
    readonly codes = new Map<string, { hash: string; sentAt: number; expiresAt: number; tries: number }>();
    /** identity -> account ID */
    readonly identities = new Map<string, string>();
    /** account ID -> its identities */
    readonly accounts = new Map<string, Set<string>>();
    readonly sessions = new Map<string, Session>();
    readonly kept = new Map<string, Map<string, AccountVisit>>();
    readonly counts = new Map<string, number>();

    async putCode(identity: string, hash: string, sentAt: number, notSince: number, expiresAt: number) {
        const waiting = this.codes.get(identity);
        if (waiting && waiting.sentAt > notSince) return false;
        this.codes.set(identity, { hash, sentAt, expiresAt, tries: 0 });
        return true;
    }

    async takeCodeTry(identity: string, max: number, nowMs: number) {
        const code = this.codes.get(identity);
        if (!code || code.expiresAt <= nowMs || code.tries >= max) return null;
        code.tries++;
        return code.hash;
    }

    async useCode(identity: string, hash: string) {
        return this.codes.get(identity)?.hash === hash && this.codes.delete(identity);
    }

    async deleteCode(identity: string) {
        this.codes.delete(identity);
    }

    async accountOf(identity: string) {
        const accountId = this.identities.get(identity);
        return accountId && this.accounts.has(accountId) ? accountId : null;
    }

    async hasAccount(accountId: string) {
        return this.accounts.has(accountId);
    }

    async signIn(identity: string, newAccountId: string) {
        const accountId = this.identities.get(identity) ?? newAccountId;
        this.identities.set(identity, accountId);
        this.accounts.set(accountId, (this.accounts.get(accountId) ?? new Set()).add(identity));
        return accountId;
    }

    async deleteAccount(accountId: string) {
        for (const identity of this.accounts.get(accountId) ?? []) this.identities.delete(identity);
        this.accounts.delete(accountId);
        this.kept.delete(accountId);
    }

    async putSession(tokenHash: string, session: Session) {
        this.sessions.set(tokenHash, { ...session });
    }

    async session(tokenHash: string) {
        return this.sessions.get(tokenHash) ?? null;
    }

    async deleteSession(tokenHash: string) {
        this.sessions.delete(tokenHash);
    }

    async putVisit(accountId: string, visit: AccountVisit) {
        const visits = this.kept.get(accountId) ?? new Map<string, AccountVisit>();
        this.kept.set(accountId, visits.set(visit.ref, withoutUndefined(visit)));
    }

    async updateVisit(accountId: string, ref: string, change: Partial<AccountVisit>) {
        const visit = this.kept.get(accountId)?.get(ref);
        if (visit) Object.assign(visit, withoutUndefined(change));
    }

    async visits(accountId: string) {
        return [...(this.kept.get(accountId)?.values() ?? [])].map((visit) => ({ ...visit }));
    }

    async count(key: string, max: number) {
        const used = this.counts.get(key) ?? 0;
        if (used >= max) return false;
        this.counts.set(key, used + 1);
        return true;
    }
}

export class MemoryDirectoryStore implements DirectoryStore {
    readonly rows = new Map<string, DirectoryItem>();
    readonly counts = new Map<string, number>();

    async get(id: string) {
        const row = this.rows.get(id);
        return row ? structuredClone(row) : null;
    }

    async put(item: DirectoryItem) {
        this.rows.set(item.id, structuredClone(withoutUndefined(item)));
    }

    async delete(id: string) {
        this.rows.delete(id);
    }

    async queue(limit: number) {
        return [...this.rows.values()].filter(isQueued).sort((a, b) => a.sentAt - b.sentAt).slice(0, limit).map((row) => structuredClone(row));
    }

    async published(prefix: string, limit: number) {
        return [...this.rows.values()]
            .filter((row): row is Listing => row.kind === 'listing' && row.status === 'published' && listingKey(row).startsWith(prefix))
            .sort((a, b) => listingKey(a).localeCompare(listingKey(b)))
            .slice(0, limit)
            .map((row) => structuredClone(row));
    }

    async count(key: string, max: number) {
        const used = this.counts.get(key) ?? 0;
        if (used >= max) return false;
        this.counts.set(key, used + 1);
        return true;
    }
}
