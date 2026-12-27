/**
 * The two sides of letting a new device in (`shared/sealed/join.ts`): the new
 * one asks with the Organisation ID and shows a number; one already approved
 * takes the request up, shows its number, and on Allow adds the device and
 * sends it the join code.
 */
import { fromBase64Url, toBase64Url } from '../../shared/sealed/bytes';
import { JOIN_NONCE_BYTES, joinCommitment, joinNumber, openJoinTicket, Party, sealJoinTicket } from '../../shared/sealed/join';
import { decodeTicket, encodeTicket, STAFF_DEVICE_NAME } from '../../shared/sealed/ticket';
import { askToJoin, endJoin, JournalClient, readJoin, revealJoinNonce, WaitingJoin } from './journal-client';
import type { SealedDevice } from './sealed-device';

const newNonce = () => globalThis.crypto.getRandomValues(new Uint8Array(JOIN_NONCE_BYTES));
const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, i) => byte === b[i]);

export type Waiting =
    | { state: 'waiting' }
    /** To be compared with what the administrator sees. */
    | { state: 'compare'; number: string }
    | { state: 'allowed'; ticket: string };

export interface AskOptions {
    origin: string;
    organisation: string;
    /** This device, with the key that opens what is sent to it. */
    device: Party & { boxKey: CryptoKey };
    fetch?: typeof fetch;
}

/** The new device's side. Its random value lives only here: a reload asks again. */
export class JoinAttempt {
    /** The first device that took the request up, with its value. No other is listened to. */
    private approver: (Party & { nonce: string }) | null = null;
    private revealed = false;

    private constructor(private readonly options: AskOptions, private readonly request: string,
        private readonly clinic: string, private readonly nonce: Uint8Array) { }

    static async ask(options: AskOptions): Promise<JoinAttempt> {
        const { origin, organisation, device } = options;
        const nonce = newNonce();
        const { request, clinic } = await askToJoin(origin, organisation, {
            device: device.device, publicKeys: toBase64Url(device.publicKeys),
            commitment: toBase64Url(await joinCommitment(device, nonce))
        }, options.fetch);
        return new JoinAttempt(options, request, clinic, nonce);
    }

    /** Asked every few seconds until the answer is `allowed`, or it throws. */
    async check(): Promise<Waiting> {
        const { origin, organisation, device, fetch: send } = this.options;
        const { approver, ticket } = await readJoin(origin, organisation, this.request, send);
        if (!approver) return { state: 'waiting' };
        if (!this.approver) {
            // Settled before the reveal is sent: it may arrive though its reply does not.
            this.approver = { device: approver.device, publicKeys: fromBase64Url(approver.publicKeys), nonce: approver.nonce };
        } else if (this.approver.device !== approver.device || this.approver.nonce !== approver.nonce ||
            !sameBytes(this.approver.publicKeys, fromBase64Url(approver.publicKeys))) {
            await this.cancel();
            throw new Error('Something changed while this device was waiting. Ask again.');
        }
        if (!this.revealed) {
            await revealJoinNonce(origin, organisation, this.request, toBase64Url(this.nonce), send);
            this.revealed = true;
        }
        const parties = { clinic: this.clinic, joining: device, approver: this.approver };
        if (!ticket) {
            const number = await joinNumber({ ...parties, joiningNonce: this.nonce, approverNonce: fromBase64Url(this.approver.nonce) });
            return { state: 'compare', number };
        }
        const code = await openJoinTicket(fromBase64Url(ticket), device.boxKey, parties);
        const held = decodeTicket(code);
        const listed = (party: Party) => {
            const key = held.devices[party.device];
            return !!key && sameBytes(key, party.publicKeys);
        };
        if (held.clinic !== this.clinic || !listed(device) || !listed(this.approver)) {
            throw new Error('What arrived is not for this device. Ask again.');
        }
        await this.cancel();
        return { state: 'allowed', ticket: code };
    }

    /** Withdraws the request; it ends by itself if this does not get through. */
    async cancel(): Promise<void> {
        const { origin, organisation, fetch: send } = this.options;
        await endJoin(origin, organisation, this.request, send).catch(() => undefined);
    }
}

export interface Approving {
    journal: JournalClient;
    clinic: string;
    /** This device, as the organisation's list has it, with its signing key. */
    me: Party & { signingKey: CryptoKey };
}

/** One new device that this one has taken up. */
export class JoinReview {
    private constructor(private readonly options: Approving, private readonly request: string,
        readonly joining: Party, private readonly commitment: Uint8Array, private readonly nonce: Uint8Array) { }

    static async start(options: Approving, waiting: WaitingJoin): Promise<JoinReview> {
        if (!STAFF_DEVICE_NAME.test(waiting.device)) throw new Error('That request is not from a NalamDesk device');
        const joining = { device: waiting.device, publicKeys: fromBase64Url(waiting.publicKeys) };
        const nonce = newNonce();
        await options.journal.reviewJoin(waiting.request, toBase64Url(nonce));
        return new JoinReview(options, waiting.request, joining, fromBase64Url(waiting.commitment), nonce);
    }

    /** Null until the new device has answered. Ends the request if the answer is not the one promised. */
    async number(): Promise<string | null> {
        const { journal, clinic, me } = this.options;
        const found = (await journal.joins()).find((join) => join.request === this.request);
        if (!found) throw new Error('The new device stopped waiting');
        if (!found.nonce) return null;
        const joiningNonce = fromBase64Url(found.nonce);
        if (!sameBytes(await joinCommitment(this.joining, joiningNonce), this.commitment)) {
            await this.refuse();
            throw new Error('That request was not what it said it was, so it was refused. Ask again on the new device.');
        }
        return joinNumber({ clinic, joining: this.joining, approver: me, joiningNonce, approverNonce: this.nonce });
    }

    /** Only for after the administrator has seen the same number on both screens. */
    async allow(sealed: SealedDevice): Promise<string> {
        const { journal, clinic, me } = this.options;
        if (!await this.number()) throw new Error('The new device has not answered yet');
        const { device, publicKeys } = this.joining;
        if (sealed.devices.former[device]) {
            await this.refuse();
            throw new Error('That device was removed before. Clear it, then ask again.');
        }
        const listed = sealed.devices.current[device];
        // Allowed again after the answer was lost: it is on the list already.
        const { devices, former, seen, keys } = listed && sameBytes(listed, publicKeys)
            ? sealed.joinDetails() : await sealed.addDevice(device, publicKeys);
        const ticket = encodeTicket({ clinic, keys, devices, former, seen });
        await journal.answerJoin(this.request, await sealJoinTicket(ticket, me.signingKey, { clinic, joining: this.joining, approver: me }));
        return device;
    }

    async refuse(): Promise<void> {
        await this.options.journal.refuseJoin(this.request);
    }
}
