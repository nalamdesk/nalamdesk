import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createJournalServer } from '../../server/sealed-journal/http';
import { Journal } from '../../server/sealed-journal/journal';
import { JOIN_LASTS_MS, MAX_WAITING_PER_ADDRESS, MAX_WAITING_PER_CLINIC } from '../../server/sealed-journal/joins';
import { JournalStore } from '../../server/sealed-journal/store';
import { fromBase64Url, toBase64Url } from '../../shared/sealed/bytes';
import { joinCommitment, joinNumber, openJoinTicket, readOrganisationId, sealJoinTicket } from '../../shared/sealed/join';
import { decodeTicket } from '../../shared/sealed/ticket';
import { loadSqlite, Sqlite3 } from '../engine/load-sqlite';
import { newDeviceKeys } from './device-keys';
import { JoinAttempt, JoinReview, Waiting } from './join';
import { askToJoin, endJoin, JournalClient, readJoin, revealJoinNonce } from './journal-client';
import { MemoryStore } from './local-store';
import { SealedDevice } from './sealed-device';
import { signUp } from './sign-up';

let sqlite3: Sqlite3;
let root: string;
let url: string;
let app: ReturnType<typeof createJournalServer>;
let store: JournalStore;
let time: number;
const opened: Array<{ close(): void }> = [];

beforeAll(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    sqlite3 = await loadSqlite();
});

beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'sealed-join-'));
    store = new JournalStore(root);
    time = Date.now();
    app = createJournalServer(new Journal(store, 300), { now: () => time });
    url = await app.listen({ port: 0, host: '127.0.0.1' });
});

afterEach(async () => {
    opened.splice(0).forEach((device) => device.close());
    await app.close();
    await fs.rm(root, { recursive: true, force: true });
});

async function newDevice(id: string) {
    return { device: id, ...await newDeviceKeys() };
}
type Device = Awaited<ReturnType<typeof newDevice>>;

async function open(device: Device, code: string) {
    const { clinic, keys, devices, former, seen } = decodeTicket(code);
    const journal = new JournalClient({ origin: url, clinic, device: device.device, signingKey: device.signingKey });
    const sealed = new SealedDevice({
        sqlite3, clinic, keys, devices, former, seen, device: device.device, signingKey: device.signingKey,
        boxKey: device.boxKey, journal, store: new MemoryStore()
    });
    opened.push(sealed);
    await sealed.open();
    return { sealed, journal, clinic };
}

/** An organisation with its first device open, and its ID. */
async function organisation() {
    const desk = await newDevice('computer-000001');
    const { ticket } = await signUp({
        sqlite3, origin: url, invite: await store.createInvite(),
        admin: { name: 'Dr. Test', username: 'doctor', password: 'a long test password' },
        device: { id: desk.device, publicKeys: desk.publicKeys, signingKey: desk.signingKey }
    });
    const first = await open(desk, ticket);
    const approving = { journal: first.journal, clinic: first.clinic, me: desk };
    return { ...first, desk, approving, id: await first.journal.organisation() };
}

const numberOn = (waiting: Waiting) => waiting.state === 'compare' ? waiting.number : waiting.state;

describe('allowing a new device', () => {
    it('gives the organisation one ID for good', async () => {
        const { id, journal, clinic } = await organisation();
        expect(id).toMatch(/^[1-9]\d{11}$/);
        expect(await journal.organisation()).toBe(id);
        expect(await new JournalStore(root).clinicWith(id)).toBe(clinic);
        expect(readOrganisationId(` ${id.slice(0, 4)}-${id.slice(4)} `)).toBe(id);
        expect(() => readOrganisationId('1234')).toThrow('12 digits');
    });

    it('shows the same number on both and hands over the records after Allow', async () => {
        const { id, approving, sealed, journal } = await organisation();
        const phone = await newDevice('phone-0000aa');
        const attempt = await JoinAttempt.ask({ origin: url, organisation: id, device: phone });
        expect(await attempt.check()).toEqual({ state: 'waiting' });

        const [waiting] = await journal.joins();
        expect(waiting.device).toBe('phone-0000aa');
        const review = await JoinReview.start(approving, waiting);
        expect(await review.number()).toBeNull();

        const shown = numberOn(await attempt.check());
        expect(shown).toMatch(/^\d{4} \d{4}$/);
        expect(await review.number()).toBe(shown);

        expect(await review.allow(sealed)).toBe('phone-0000aa');
        const answer = await attempt.check();
        if (answer.state !== 'allowed') throw new Error(answer.state);
        const second = await open(phone, answer.ticket);
        expect(await second.sealed.checkCode()).toEqual(await sealed.checkCode());
        expect(await journal.joins()).toEqual([]);
    });

    it('can be allowed again when the answer never arrived', async () => {
        const { id, approving, sealed, journal } = await organisation();
        const phone = await newDevice('phone-0000aa');
        // Added, and then the page that was waiting was closed.
        await sealed.addDevice(phone.device, phone.publicKeys);
        const attempt = await JoinAttempt.ask({ origin: url, organisation: id, device: phone });
        const review = await JoinReview.start(approving, (await journal.joins())[0]);
        await attempt.check();
        await review.allow(sealed);
        expect((await attempt.check()).state).toBe('allowed');
    });

    it('does not add a removed device again', async () => {
        const { id, approving, sealed, journal } = await organisation();
        const phone = await newDevice('phone-0000aa');
        await sealed.addDevice(phone.device, phone.publicKeys);
        await sealed.removeDevice(phone.device);
        const attempt = await JoinAttempt.ask({ origin: url, organisation: id, device: phone });
        const review = await JoinReview.start(approving, (await journal.joins())[0]);
        await attempt.check();
        await expect(review.allow(sealed)).rejects.toThrow('removed before');
        await expect(attempt.check()).rejects.toThrow('ended');
    });

    it('refuses a new device that reveals something other than what it committed to', async () => {
        const { id, approving, journal, clinic } = await organisation();
        const phone = await newDevice('phone-0000aa');
        const asked = await askToJoin(url, id, {
            device: phone.device, publicKeys: toBase64Url(phone.publicKeys),
            commitment: toBase64Url(await joinCommitment(phone, new Uint8Array(32).fill(1)))
        });
        expect(asked.clinic).toBe(clinic);
        const review = await JoinReview.start(approving, (await journal.joins())[0]);
        await revealJoinNonce(url, id, asked.request, toBase64Url(new Uint8Array(32).fill(2)));
        await expect(review.number()).rejects.toThrow('not what it said');
        await expect(readJoin(url, id, asked.request)).rejects.toThrow('ended');
    });

    it('stops the new device if the other side changes its mind', async () => {
        const { id, approving, journal } = await organisation();
        const phone = await newDevice('phone-0000aa');
        let swap = false;
        const lying: typeof fetch = async (input, init) => {
            const response = await fetch(input, init);
            if (!swap || init?.method !== 'GET') return response;
            const state = await response.json();
            return Response.json({ ...state, approver: { ...state.approver, nonce: toBase64Url(new Uint8Array(32)) } });
        };
        const attempt = await JoinAttempt.ask({ origin: url, organisation: id, device: phone, fetch: lying });
        await JoinReview.start(approving, (await journal.joins())[0]);
        await attempt.check();
        swap = true;
        await expect(attempt.check()).rejects.toThrow('Something changed');
        expect(await journal.joins()).toEqual([]);
    });

    it('lets one screen take a request up, and only that one answer it', async () => {
        const { id, approving, journal, sealed } = await organisation();
        const phone = await newDevice('phone-0000aa');
        await JoinAttempt.ask({ origin: url, organisation: id, device: phone });
        const [waiting] = await journal.joins();
        await JoinReview.start(approving, waiting);
        await expect(JoinReview.start(approving, waiting)).rejects.toThrow('Another screen');

        const tablet = await newDevice('tablet-0000bb');
        await sealed.addDevice(tablet.device, tablet.publicKeys);
        const other = new JournalClient({ origin: url, clinic: approving.clinic, device: tablet.device, signingKey: tablet.signingKey });
        await expect(other.answerJoin(waiting.request, new Uint8Array(200))).rejects.toThrow('not ready');
    });

    it('can be turned down, and ends by itself after a while', async () => {
        const { id, approving, journal } = await organisation();
        const phone = await newDevice('phone-0000aa');
        const refused = await JoinAttempt.ask({ origin: url, organisation: id, device: phone });
        await (await JoinReview.start(approving, (await journal.joins())[0])).refuse();
        await expect(refused.check()).rejects.toThrow('ended');

        const slow = await JoinAttempt.ask({ origin: url, organisation: id, device: phone });
        time += JOIN_LASTS_MS;
        await expect(slow.check()).rejects.toThrow('ended');
    });

    it('knows a request only under its own organisation', async () => {
        const { id, journal } = await organisation();
        const phone = await newDevice('phone-0000aa');
        const asked = await askToJoin(url, id, {
            device: phone.device, publicKeys: toBase64Url(phone.publicKeys),
            commitment: toBase64Url(await joinCommitment(phone, new Uint8Array(32)))
        });
        await expect(readJoin(url, '100000000000', asked.request)).rejects.toThrow('ended');
        await endJoin(url, '100000000000', asked.request);
        expect(await journal.joins()).toHaveLength(1);
    });

    it('answers only real requests, and only so many at once', async () => {
        const { id, journal } = await organisation();
        const phone = await newDevice('phone-0000aa');
        await expect(JoinAttempt.ask({ origin: url, organisation: '100000000000', device: phone })).rejects.toThrow('No organisation');
        for (const device of ['recovery-0123456789abcdef', 'connector-0000aa', 'anything']) {
            await expect(JoinAttempt.ask({ origin: url, organisation: id, device: { ...phone, device } }))
                .rejects.toThrow('Not a request to join');
        }
        /** As the proxy in front would pass on a request from that address. */
        const from = (address: string) => JoinAttempt.ask({
            origin: url, organisation: id, device: phone,
            fetch: (input, init) => fetch(input, { ...init, headers: { ...init?.headers, 'x-forwarded-for': address } })
        });
        for (let i = 0; i < MAX_WAITING_PER_ADDRESS; i++) await from('203.0.113.1');
        await expect(from('203.0.113.1')).rejects.toThrow('Too many');
        // One address filling its share leaves room for others, up to the organisation's.
        for (let i = MAX_WAITING_PER_ADDRESS; i < MAX_WAITING_PER_CLINIC; i++) await from(`198.51.100.${i}`);
        await expect(from('192.0.2.1')).rejects.toThrow('Too many');
        expect(await journal.joins()).toHaveLength(MAX_WAITING_PER_CLINIC);
    });

    it('binds the number and the join code to both devices', async () => {
        const [phone, desk, other] = await Promise.all(['phone-0000aa', 'computer-000001', 'computer-000002'].map(newDevice));
        const values = {
            clinic: 'clinic-1', joining: phone, approver: desk,
            joiningNonce: new Uint8Array(32).fill(1), approverNonce: new Uint8Array(32).fill(2)
        };
        const number = await joinNumber(values);
        for (const changed of [
            { clinic: 'clinic-2' }, { joining: { ...phone, publicKeys: other.publicKeys } },
            { approver: { ...desk, publicKeys: other.publicKeys } }, { approverNonce: new Uint8Array(32).fill(3) }
        ]) expect(await joinNumber({ ...values, ...changed })).not.toBe(number);

        const parties = { clinic: 'clinic-1', joining: phone, approver: desk };
        const sealed = await sealJoinTicket('the join code', desk.signingKey, parties);
        expect(await openJoinTicket(sealed, phone.boxKey, parties)).toBe('the join code');
        await expect(openJoinTicket(sealed, other.boxKey, parties)).rejects.toThrow('cannot be opened');
        await expect(openJoinTicket(sealed, phone.boxKey, { ...parties, approver: other })).rejects.toThrow('cannot be opened');
        const forged = await sealJoinTicket('another', other.signingKey, parties);
        await expect(openJoinTicket(forged, phone.boxKey, parties)).rejects.toThrow('cannot be opened');
        const altered = sealed.slice();
        altered[50] ^= 1;
        await expect(openJoinTicket(altered, phone.boxKey, parties)).rejects.toThrow('cannot be opened');
        expect(fromBase64Url(toBase64Url(sealed))).toEqual(sealed);
    });
});
