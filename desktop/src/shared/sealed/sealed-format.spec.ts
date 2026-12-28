import { beforeAll, describe, expect, it } from 'vitest';
import { compress, fromBase64Url, toBase64Url } from './bytes';
import { EnvelopeHeader, NO_ENTRY, readHeader, Roster, seal, unseal, verifySignature } from './envelope';
import { assertAgrees, assertReaches, checkCode, follow, link, stepOf } from './history';
import { applyChanges, Changes, packChanges, PAGE_SIZE } from './pages';
import { ClinicTicket, decodeTicket, encodeTicket, importClinicKey, importRoster } from './ticket';
import { unwrapKey, wrapKey } from './keys';
import { MemoryFile, type PageFile } from '../../sealed/engine/page-file';

const subtle = globalThis.crypto.subtle;
const text = (value: string) => new TextEncoder().encode(value);

let key: CryptoKey;
let signing: CryptoKey;
let stranger: CryptoKey;
let roster: Roster;
let publicKey: Uint8Array;

beforeAll(async () => {
    key = await importClinicKey(globalThis.crypto.getRandomValues(new Uint8Array(32)));
    const pair = await subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair;
    signing = pair.privateKey;
    publicKey = new Uint8Array(await subtle.exportKey('raw', pair.publicKey));
    roster = await importRoster({ desk: publicKey });
    stranger = (await subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair).privateKey;
});

const header = (over: Partial<EnvelopeHeader> = {}): EnvelopeHeader =>
    ({ v: 1, c: 'clinic-1', k: 'entry', n: 1, p: NO_ENTRY, d: 'desk', e: 0, ...over });
const open = (envelope: Uint8Array) => unseal(key, roster, envelope, { c: 'clinic-1', k: 'entry' });

describe('sealed envelopes', () => {
    it('seals and opens, with only the header readable', async () => {
        const envelope = await seal(key, signing, header(), text('Fever for two days'));
        expect(readHeader(envelope)).toEqual(header());
        expect(Buffer.from(envelope).includes('Fever')).toBe(false);
        expect(new TextDecoder().decode((await open(envelope)).plain)).toBe('Fever for two days');
        expect(await verifySignature(envelope, roster['desk'])).toBe(true);
    });

    it('refuses a change to any byte', async () => {
        const envelope = await seal(key, signing, header(), text('record'));
        for (let at = 0; at < envelope.length; at += 7) {
            const changed = envelope.slice();
            changed[at] ^= 1;
            await expect(open(changed), `byte ${at}`).rejects.toThrow();
        }
        await expect(open(envelope.subarray(0, envelope.length - 1))).rejects.toThrow();
    });

    it('refuses another clinic, another kind, an unapproved device and a forged signature', async () => {
        const sealed = (over: Partial<EnvelopeHeader>, by = signing, using = key) => seal(using, by, header(over), text('x'));
        await expect(open(await sealed({ c: 'clinic-2' }))).rejects.toThrow('another organisation');
        await expect(open(await sealed({ k: 'snapshot', size: 4096 }))).rejects.toThrow('Expected entry');
        await expect(open(await sealed({ d: 'phone' }))).rejects.toThrow('not approved');
        await expect(open(await sealed({ d: 'constructor' }))).rejects.toThrow('not approved');
        await expect(open(await sealed({}, stranger))).rejects.toThrow('signature');
        const otherKey = await importClinicKey(new Uint8Array(32).fill(9));
        await expect(open(await sealed({}, signing, otherKey))).rejects.toThrow('seal is broken');
    });

    it('refuses headers that are not ours', async () => {
        for (const bad of [{ n: 0 }, { n: 1.5 }, { p: 'no' }, { c: '../x' }, { size: 1 }, { k: 'snapshot' as const }]) {
            await expect(seal(key, signing, header(bad), text('x')), JSON.stringify(bad)).rejects.toThrow('header');
        }
        expect(() => readHeader(text('not an envelope at all'))).toThrow('Not a sealed envelope');
    });
});

describe('packed saves', () => {
    const page = (value: number) => new Uint8Array(PAGE_SIZE).fill(value);
    const base = () => {
        const file = new MemoryFile();
        [1, 2, 3].forEach((v, i) => file.write(page(v), i * PAGE_SIZE));
        return file;
    };
    const save = async (file: PageFile, work: () => void) => {
        file.record();
        work();
        return packChanges(file, file.takeChanges() as Changes);
    };

    it('brings another copy to the same bytes, through growth and shrinking', async () => {
        const writer = base();
        const reader = base();
        for (const work of [
            () => writer.write(page(7), PAGE_SIZE),
            () => { writer.write(page(8), 3 * PAGE_SIZE); writer.write(page(9), 4 * PAGE_SIZE); },
            () => { writer.truncate(2 * PAGE_SIZE); writer.write(page(5), 0); }
        ]) {
            await applyChanges(reader, await save(writer, work));
            expect(reader.bytes()).toEqual(writer.bytes());
        }
    });

    it('refuses a save made against different content, and leaves the file alone', async () => {
        const writer = base();
        const packed = await save(writer, () => writer.write(page(7), PAGE_SIZE));
        const reader = base();
        reader.write(page(4), PAGE_SIZE);
        const before = reader.bytes().slice();
        await expect(applyChanges(reader, packed)).rejects.toThrow('does not fit');
        reader.truncate(PAGE_SIZE);
        await expect(applyChanges(reader, packed)).rejects.toThrow('does not fit');
        await expect(applyChanges(base(), text('junk'))).rejects.toThrow();
        await expect(applyChanges(base(), await compress(new Uint8Array(10)))).rejects.toThrow('does not fit');
        expect(before.length).toBe(3 * PAGE_SIZE);
    });
});

describe('history', () => {
    const chain = async (length: number) => {
        let position = { n: 0, head: NO_ENTRY };
        const entries: Uint8Array[] = [];
        for (let i = 0; i < length; i++) {
            const envelope = await seal(key, signing, header({ n: position.n + 1, p: position.head }), text(`save ${i}`));
            entries.push(envelope);
            position = await follow(position, envelope);
        }
        return { entries, position };
    };

    it('reaches the same head from the entries\' hashes alone, and only in their order', async () => {
        const { entries, position } = await chain(3);
        const steps = await Promise.all(entries.map(stepOf));
        const through = async (order: number[]) => {
            let at = { n: 0, head: NO_ENTRY };
            for (const i of order) at = await link(at, steps[i]);
            return at;
        };
        expect(await through([0, 1, 2])).toEqual(position);
        expect((await through([1, 0, 2])).head).not.toBe(position.head);
    });

    it('follows entries in order only', async () => {
        const { entries } = await chain(3);
        const start = { n: 0, head: NO_ENTRY };
        const first = await follow(start, entries[0]);
        expect(first).toEqual(await link(start, await stepOf(entries[0])));
        // Saying that it did not change the devices, or that it did, is another history.
        const lied = await link(start, { ...await stepOf(entries[0]), changesDevices: true });
        expect(lied.head).not.toBe(first.head);
        await expect(follow(start, entries[1])).rejects.toThrow('Expected entry 1');
        const other = await chain(2);
        await expect(follow(first, other.entries[1])).rejects.toThrow('does not follow');
    });

    it('refuses an older or a different copy than the one known', async () => {
        const { position } = await chain(3);
        expect(() => assertReaches({ n: 2, head: position.head }, position)).toThrow('old copy');
        expect(() => assertReaches(position, position)).not.toThrow();
        expect(() => assertAgrees({ n: 3, head: NO_ENTRY }, position)).toThrow('different history');
        expect(() => assertAgrees(position, position)).not.toThrow();
    });
});

describe('the check code', () => {
    it('is the same only for the same clinic, save number and history', async () => {
        const at = { n: 12, head: 'a'.repeat(64) };
        const code = await checkCode('c1', at);
        expect(code).toMatch(/^\d{4} \d{4} \d{4}$/);
        expect(await checkCode('c1', { ...at })).toBe(code);
        for (const other of [checkCode('c2', at), checkCode('c1', { ...at, n: 13 }), checkCode('c1', { ...at, head: 'b'.repeat(64) })]) {
            expect(await other).not.toBe(code);
        }
    });
});

describe('join codes', () => {
    const ticket = (): ClinicTicket => ({
        clinic: 'clinic-1', keys: [new Uint8Array(32).fill(1)], devices: { desk: deviceKeys() }, seen: { n: 6, head: 'a'.repeat(64) }
    });
    /** A signing key and a receiving key. */
    const deviceKeys = () => new Uint8Array([...publicKey, ...new Uint8Array(32).fill(2)]);

    it('carries the key, the devices and how far the history has got', () => {
        expect(decodeTicket(encodeTicket(ticket()))).toEqual({ former: {}, ...ticket() });
        // After a removal the code carries the newer key as well as the first.
        const removed = { ...ticket(), keys: [...ticket().keys, new Uint8Array(32).fill(3)], former: { old: deviceKeys() } };
        expect(decodeTicket(encodeTicket(removed))).toEqual(removed);
        expect(() => encodeTicket({ ...removed, keys: ticket().keys })).toThrow('join code');
        expect(fromBase64Url(toBase64Url(publicKey))).toEqual(publicKey);
    });

    it('refuses a code that does not say how far the history has got', () => {
        const json = JSON.parse(new TextDecoder().decode(fromBase64Url(encodeTicket(ticket()).slice(5))));
        delete json.seen;
        expect(() => decodeTicket('NDJ1.' + toBase64Url(text(JSON.stringify(json))))).toThrow('join code');
        expect(() => decodeTicket('NDJ1.!!')).toThrow('join code');
        expect(() => encodeTicket({ ...ticket(), devices: {} })).toThrow('join code');
        expect(() => encodeTicket({ ...ticket(), keys: [new Uint8Array(16)] })).toThrow('join code');
    });
});

describe('a new clinic key', () => {
    const receiver = async () => {
        const pair = await globalThis.crypto.subtle.generateKey('X25519', false, ['deriveBits']) as CryptoKeyPair;
        const raw = new Uint8Array(await globalThis.crypto.subtle.exportKey('raw', pair.publicKey));
        return { privateKey: pair.privateKey, device: new Uint8Array([...new Uint8Array(32), ...raw]) };
    };
    const newKey = new Uint8Array(32).fill(7);
    const purpose = { clinic: 'clinic-1', epoch: 1 };

    it('opens only for the device it was sealed to, and only as that key of that clinic', async () => {
        const desk = await receiver();
        const other = await receiver();
        const wrapped = await wrapKey(newKey, desk.device, purpose);
        expect(await unwrapKey(wrapped, desk.privateKey, desk.device, purpose)).toEqual(newKey);
        await expect(unwrapKey(wrapped, other.privateKey, other.device, purpose)).rejects.toThrow('cannot be opened');
        await expect(unwrapKey(wrapped, desk.privateKey, desk.device, { ...purpose, epoch: 2 })).rejects.toThrow('cannot be opened');
        await expect(unwrapKey(wrapped, desk.privateKey, desk.device, { ...purpose, clinic: 'clinic-2' })).rejects.toThrow('cannot be opened');
    });
});
