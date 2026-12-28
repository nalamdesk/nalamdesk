import { beforeEach, describe, expect, it, vi } from 'vitest';
import { KEEP_MS, REQUEST_MS } from './outside';
import { outsideRecords, type OutsideFolder } from './outside-records';

const HOUR = 60 * 60 * 1000;
let clock: number;
let held: Map<string, { contents: Uint8Array; at: number }>;
let writes: string[];

/** One folder that several devices change, as our service keeps it. */
const folder = (): OutsideFolder => ({
    read: async (name) => held.get(name)?.contents ?? null,
    write: async (name, contents, over) => {
        const now = held.get(name)?.contents ?? null;
        if (now && over ? !Buffer.from(now).equals(over) : now !== over) return false;
        held.set(name, { contents: Uint8Array.from(contents), at: clock });
        writes.push(name);
        return true;
    },
    remove: async (name) => { held.delete(name); },
    olderThan: async (ms) => [...held].filter(([, file]) => clock - file.at > ms).map(([name]) => name)
});
const device = (over: Partial<Parameters<typeof outsideRecords>[0]> = {}) => outsideRecords({
    folder: folder(), now: () => clock,
    seal: (plain) => Buffer.from(plain.map((byte) => byte ^ 0x5a)), open: (sealed) => Buffer.from(sealed.map((byte) => byte ^ 0x5a)), ...over
});
const file = (artefactId: string) => ({ artefactId, consentId: 1, facilityId: 1, at: 5 });
const record = (title: string) => ({ careContextRef: null, bundleJson: JSON.stringify({ title }) });
const titles = async (from: ReturnType<typeof device>, artefactId: string) =>
    (await from.read(artefactId)).map(({ bundleJson }) => JSON.parse(bundleJson).title).sort();

beforeEach(() => {
    clock = Date.parse('2027-01-01T00:00:00Z');
    held = new Map();
    writes = [];
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

describe('records from other hospitals, on several devices', () => {
    it('keeps what every device adds at the same moment, and a repeat once', async () => {
        const devices = [device(), device(), device()];
        await Promise.all(devices.map((one, i) => one.add(file('a'), [record('same'), record(`from ${i}`)])));
        for (const one of devices) expect(await titles(one, 'a')).toEqual(['from 0', 'from 1', 'from 2', 'same']);
        // The index and one file: none left from the tries that did not count.
        expect(held.size).toBe(2);
        expect(await devices[1].files()).toEqual([file('a')]);
        const before = writes.length;
        await devices[0].add(file('a'), [record('same')]);
        expect(writes).toHaveLength(before);
    });

    it('forgets a file for every device, and writes nothing readable', async () => {
        const [one, other] = [device(), device()];
        await one.add(file('a'), [record('Made-up Secret')]);
        await one.add(file('b'), [record('kept')]);
        expect([...held.values()].some(({ contents }) => Buffer.from(contents).includes('Made-up Secret'))).toBe(false);
        await other.remove(['a', 'never there']);
        expect(await titles(one, 'a')).toEqual([]);
        expect(await titles(one, 'b')).toEqual(['kept']);
        expect(held.size).toBe(2);
    });

    it('uses a new key for every change, so an old one opens nothing written later', async () => {
        const one = device();
        await one.add(file('a'), [record('first')]);
        const names = [...held.keys()].filter((name) => name !== 'index');
        await one.add(file('a'), [record('second')]);
        expect([...held.keys()]).not.toContain(names[0]);
        expect(await titles(one, 'a')).toEqual(['first', 'second']);
    });

    it('hands every device the keys of a request, until each page has come or two days have passed', async () => {
        const [one, other] = [device(), device()];
        const material = await one.newRequest('request-1');
        expect(await other.request('request-1')).toMatchObject({ nonce: material.nonce });
        await Promise.all([one.pageKept('request-1', 1, 2), other.pageKept('request-1', 1, 2)]);
        expect(await one.request('request-1')).not.toBeNull();
        await other.pageKept('request-1', 2, 2);
        expect(await one.request('request-1')).toBeNull();

        await one.newRequest('request-2');
        clock += REQUEST_MS;
        expect(await other.request('request-2')).toBeNull();
        await other.tidy();
        expect(Buffer.from(held.get('index')!.contents.map((byte) => byte ^ 0x5a)).toString()).not.toContain('PRIVATE');
    });

    it('lets go of records after 30 days, and of files nothing names, but not one just written', async () => {
        const one = device();
        await one.add(file('a'), [record('old')]);
        clock += KEEP_MS - HOUR;
        await one.add(file('a'), [record('new')]);
        await one.add(file('b'), [record('new')]);
        held.set('0'.repeat(32), { contents: new Uint8Array(1), at: clock });
        clock += HOUR;
        expect(await titles(device(), 'a')).toEqual(['new']);
        await one.tidy();
        expect(await titles(one, 'a')).toEqual(['new']);
        expect(held.has('0'.repeat(32))).toBe(true);
        clock += 1;
        await one.tidy();
        expect(held.has('0'.repeat(32))).toBe(false);
        expect(await titles(one, 'b')).toEqual(['new']);
        clock += KEEP_MS;
        await one.tidy();
        await one.tidy();
        expect([...held.keys()]).toEqual(['index']);
    });

    it('seals the index again once a device has been removed', async () => {
        let epoch = 0;
        const one = device({ epoch: () => epoch });
        await one.add(file('a'), [record('kept')]);
        await one.tidy();
        const before = writes.length;
        await one.tidy();
        expect(writes).toHaveLength(before);
        epoch = 1;
        await one.tidy();
        expect(writes.slice(before)).toEqual(['index']);
    });

    it('takes nothing away when the answer to a save is lost', async () => {
        const lossy = folder();
        const { write } = lossy;
        lossy.write = async (name, contents, over) => {
            const done = await write(name, contents, over);
            if (name === 'index') throw new Error('No connection to the service');
            return done;
        };
        await expect(device({ folder: lossy }).add(file('a'), [record('counted')])).rejects.toThrow('No connection');
        expect(await titles(device(), 'a')).toEqual(['counted']);
    });

    it('does not trip over a file that was tampered with', async () => {
        const one = device();
        await one.add(file('a'), [record('spoilt')]);
        const name = [...held.keys()].find((key) => key !== 'index')!;
        held.get(name)!.contents[40] ^= 1;
        expect(await titles(one, 'a')).toEqual([]);
    });
});
