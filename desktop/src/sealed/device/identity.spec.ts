import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeTicket } from '../../shared/sealed/ticket';
import { JournalError, Unreachable } from './journal-client';

const half = vi.fn();
vi.mock('./journal-client', async (original) => ({
    ...await original<typeof import('./journal-client')>(),
    JournalClient: class { half = half; }
}));

const service = { origin: 'https://made-up.example.in' };
const CODES = ['made-up-code'];
let kept: Map<string, unknown>;

/** As much of the browser's database as is used here. */
function madeUpIndexedDb() {
    kept = new Map();
    const later = <T>(result?: T) => {
        const also: Array<() => void> = [];
        const request: any = { result, addEventListener: (_: 'success', then: () => void) => also.push(then) };
        queueMicrotask(() => { request.onsuccess?.(); also.forEach((then) => then()); });
        return request;
    };
    const store = {
        get: (name: string) => later(kept.get(name)),
        put: (value: unknown, name: string) => { kept.set(name, structuredClone(value)); return later(); },
        delete: (name: string) => { kept.delete(name); return later(); }
    };
    const transaction = () => {
        const one: any = { objectStore: () => store };
        setTimeout(() => one.oncomplete?.());
        return one;
    };
    return { open: () => later({ transaction, close: () => undefined }) };
}

/** The same browser with its pages opened afresh. */
async function pages() {
    vi.resetModules();
    return import('./identity');
}

async function member() {
    const { newIdentity } = await pages();
    const { identity, keep } = await newIdentity('phone');
    const ticket = encodeTicket({ clinic: 'clinic-1', keys: [new Uint8Array(32)], devices: { [identity.device]: identity.publicKeys }, seen: { n: 0, head: '0'.repeat(64) } } as any);
    await keep({ ticket, recoveryCodes: CODES });
    return { ticket, device: identity.device };
}

/** Opens the outer lock, as whoever copied the browser's files could. */
async function whatIsReadable() {
    const { unlock } = await import('./split');
    const { cipher, secrets } = kept.get('identity') as any;
    return JSON.stringify(await unlock(cipher, secrets));
}

beforeEach(() => {
    vi.stubGlobal('indexedDB', madeUpIndexedDb());
    half.mockReset().mockResolvedValue(new Uint8Array(32).fill(7));
});
afterEach(() => vi.unstubAllGlobals());

describe('what a browser keeps', () => {
    it('opens only with the service\'s half, from the first opening on', async () => {
        const { ticket, device } = await member();
        expect(await whatIsReadable()).toContain(ticket);
        const first = await pages();
        expect(await first.loadIdentity(service)).toMatchObject({ device, ticket, clinic: 'clinic-1', recoveryCodes: CODES });
        expect(await whatIsReadable()).not.toMatch(/ticket|boxKey|recoveryCodes/);
        await first.loadIdentity(service);
        expect(half).toHaveBeenCalledOnce();

        const next = await pages();
        expect(await next.loadIdentity(service)).toMatchObject({ device, ticket });
        half.mockResolvedValue(new Uint8Array(32).fill(8));
        await expect((await pages()).loadIdentity(service)).rejects.toThrow();
    });

    it('stays shut once the device is removed, which it can still find out', async () => {
        const { device } = await member();
        await (await pages()).loadIdentity(service);
        half.mockRejectedValue(new JournalError('This device was removed from the organisation', 403));
        const after = await pages();
        await expect(after.loadIdentity(service)).rejects.toMatchObject({ status: 403 });
        expect(await after.whoAmI()).toMatchObject({ device, clinic: 'clinic-1' });
    });

    it('loses nothing when the service does not answer at the first opening', async () => {
        const { ticket } = await member();
        half.mockRejectedValueOnce(new Unreachable());
        const first = await pages();
        expect(await first.loadIdentity(service)).toMatchObject({ ticket, recoveryCodes: CODES });
        await first.updateIdentity({ recoveryCodes: undefined });
        expect(await (await pages()).loadIdentity(service)).toMatchObject({ ticket, recoveryCodes: undefined });
        half.mockRejectedValue(new Unreachable());
        await expect((await pages()).loadIdentity(service)).rejects.toThrow('No connection');
    });

    it('takes changes, also when another tab split it with a half of its own', async () => {
        const { ticket } = await member();
        const one = await pages();
        await one.loadIdentity(service);
        const { cipher, secrets, ...rest } = structuredClone(kept.get('identity')) as any;
        const other = await pages();
        await other.loadIdentity(service);
        await other.updateIdentity({ organisation: '123456789012' });
        await one.updateIdentity({ recoveryCodes: undefined });
        expect(await one.loadIdentity(service)).toMatchObject({ ticket, organisation: '123456789012', recoveryCodes: undefined });
        expect(rest.shut).toBeDefined();
    });

    it('goes on with the half of the tab that was first, when two split it at once', async () => {
        const { ticket } = await member();
        const [one, other] = [await pages(), await pages()];
        await Promise.all([one.loadIdentity(service), other.loadIdentity(service)]);
        await Promise.all([one.updateIdentity({ recoveryCodes: undefined }), other.updateIdentity({ organisation: '123456789012' })]);
        const after = { ticket, organisation: '123456789012', recoveryCodes: undefined };
        for (const tab of [one, other, await pages()]) expect(await tab.loadIdentity(service)).toMatchObject(after);
        expect(await whatIsReadable()).not.toMatch(/ticket|boxKey|recoveryCodes/);
    });

    it('opens without the service for three days, only in a build that says so', async () => {
        const { ticket } = await member();
        await (await pages()).loadIdentity({ ...service, keep: true });
        half.mockRejectedValue(new Unreachable());
        expect(await (await pages()).loadIdentity({ ...service, keep: true })).toMatchObject({ ticket });
        await expect((await pages()).loadIdentity(service)).rejects.toThrow('No connection');
        vi.useFakeTimers({ now: Date.now() + 73 * 60 * 60 * 1000, toFake: ['Date'] });
        await expect((await pages()).loadIdentity({ ...service, keep: true })).rejects.toThrow('No connection');
        vi.useRealTimers();
    });
});
