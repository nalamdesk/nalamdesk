/**
 * New devices waiting to be allowed in. Kept in memory only, for a few minutes:
 * the service passes values between two devices and can read nothing of the
 * join code it carries (`shared/sealed/join.ts`). It learns no username or
 * password.
 */
import { randomBytes } from 'node:crypto';
import { Refused } from './refused';

export const JOIN_LASTS_MS = 10 * 60_000;
export const MAX_WAITING_PER_CLINIC = 10;
/** Fewer than a clinic's, so that one stranger who knows its ID cannot keep every new device out. */
export const MAX_WAITING_PER_ADDRESS = 3;
export const MAX_WAITING = 2000;

/** Base64url, as the two devices read them. */
export interface Asking {
    device: string;
    publicKeys: string;
    commitment: string;
}

export interface Approver {
    device: string;
    publicKeys: string;
    nonce: string;
}

interface Join extends Asking {
    clinic: string;
    organisation: string;
    /** Where it was asked from. */
    address: string;
    until: number;
    approver?: Approver;
    /** What the commitment was to. */
    nonce?: string;
    ticket?: Buffer;
}

export class Joins {
    private readonly waiting = new Map<string, Join>();

    constructor(private readonly now: () => number = Date.now) { }

    /** Returns the name by which the new device follows its request. */
    ask(clinic: string, organisation: string, address: string, { device, publicKeys, commitment }: Asking): string {
        this.expire();
        const theirs = [...this.waiting.values()].filter((join) => join.clinic === clinic);
        if (theirs.filter((join) => join.address === address).length >= MAX_WAITING_PER_ADDRESS ||
            theirs.length >= MAX_WAITING_PER_CLINIC || this.waiting.size >= MAX_WAITING) {
            throw new Refused('Too many devices are waiting. Try again in a few minutes.', 429);
        }
        const request = randomBytes(16).toString('base64url');
        this.waiting.set(request, { clinic, organisation, address, device, publicKeys, commitment, until: this.now() + JOIN_LASTS_MS });
        return request;
    }

    /** What a clinic's devices see: who is waiting. */
    list(clinic: string) {
        this.expire();
        return [...this.waiting].filter(([, join]) => join.clinic === clinic && !join.ticket)
            .map(([request, { device, publicKeys, commitment, approver, nonce }]) =>
                ({ request, device, publicKeys, commitment, approver: approver?.device, nonce }));
    }

    /** One device takes a request up, once: a second value would give a second guess at the number. */
    review(clinic: string, request: string, approver: Approver) {
        const join = this.of(clinic, request);
        if (join.approver) throw new Refused('Another screen is already allowing this device. Refuse it there, or ask again on the new one.', 409);
        join.approver = approver;
    }

    /** The new device shows what it committed to, once it has the approver's value. */
    reveal(organisation: string, request: string, nonce: string) {
        const join = this.asked(organisation, request);
        if (!join.approver || (join.nonce && join.nonce !== nonce)) throw new Refused('Ask to join again', 409);
        join.nonce = nonce;
    }

    answer(clinic: string, request: string, from: string, ticket: Buffer) {
        const join = this.of(clinic, request);
        if (join.approver?.device !== from || !join.nonce) throw new Refused('This request is not ready to be allowed', 409);
        join.ticket = ticket;
    }

    refuse(clinic: string, request: string) {
        this.of(clinic, request);
        this.waiting.delete(request);
    }

    /** Where a request stands, for the device that made it. */
    state(organisation: string, request: string) {
        const { approver, ticket } = this.asked(organisation, request);
        return { approver, ticket: ticket?.toString('base64url') };
    }

    /** By the new device: it has what it came for, or gave up. */
    end(organisation: string, request: string) {
        if (this.waiting.get(request)?.organisation === organisation) this.waiting.delete(request);
    }

    private get(request: string): Join {
        this.expire();
        const join = this.waiting.get(request);
        if (!join) throw new Refused('This request has ended. Ask again.', 404);
        return join;
    }

    /** By the new device, which names the organisation so that a request can be routed to where it is held. */
    private asked(organisation: string, request: string): Join {
        const join = this.get(request);
        if (join.organisation !== organisation) throw new Refused('This request has ended. Ask again.', 404);
        return join;
    }

    private of(clinic: string, request: string): Join {
        const join = this.get(request);
        if (join.clinic !== clinic) throw new Refused('This request has ended. Ask again.', 404);
        return join;
    }

    private expire() {
        const now = this.now();
        for (const [request, join] of this.waiting) {
            if (join.until <= now) this.waiting.delete(request);
        }
    }
}
