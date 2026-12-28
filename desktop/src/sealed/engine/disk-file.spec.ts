import { randomBytes } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { BrowserDatabase } from './database';
import { MemoryDisk } from '../testing/memory-disks';
import { DiskFile } from './disk-file';
import { loadSqlite, Sqlite3 } from './load-sqlite';
import { MemoryFile, PAGE_SIZE, type PageChanges } from './page-file';

let sqlite3: Sqlite3;
beforeAll(async () => { sqlite3 = await loadSqlite(); });

const page = (value: number) => new Uint8Array(PAGE_SIZE).fill(value);
const key = Uint8Array.from(randomBytes(32));

/** A disk that can stop after so many writes, part of the way through the last. */
class FailingDisk extends MemoryDisk {
    constructor(private readonly power: { left: number }) { super(); }
    override write(from: Uint8Array, at: number) {
        const last = this.power.left-- <= 0;
        super.write(last ? from.subarray(0, from.length >> 1) : from, at);
        if (last) throw new Error('The power went');
    }
}
const disksOf = () => {
    const power = { left: Infinity };
    const disks = { pages: new FailingDisk(power), logs: [new FailingDisk(power), new FailingDisk(power)] as [FailingDisk, FailingDisk] };
    return { power, disks };
};

/** A save's changes as text, which compares quickly. */
const told = (changes: PageChanges | null) => changes && JSON.stringify([changes.sizeBefore, changes.sizeAfter,
    ...changes.pages.map(({ page: index, before }) => [index, before && Buffer.from(before).toString('base64')]), [...changes.touched.keys()]]);

describe('a database file on the device', () => {
    it('does what one in memory does, whatever is written, cut, undone and settled', () => {
        // The same made-up steps on both.
        let state = 7;
        const random = (below: number) => (state = (state * 48271) % 2147483647) % below;
        const { disks } = disksOf();
        const start = Uint8Array.from(randomBytes(6 * PAGE_SIZE));
        const memory = new MemoryFile(start);
        let disk = DiskFile.create(disks, key, start, '0', 3);
        for (let step = 1; step <= 400; step++) {
            for (const file of [memory, disk]) file.record();
            for (let i = random(4); i >= 0; i--) {
                if (random(5) === 0) {
                    const size = random(12) * PAGE_SIZE;
                    for (const file of [memory, disk]) file.truncate(size);
                } else {
                    const [bytes, at] = [Uint8Array.from(randomBytes(random(2 * PAGE_SIZE) + 1)), random(10 * PAGE_SIZE)];
                    for (const file of [memory, disk]) file.write(bytes, at);
                }
            }
            // As SQLite leaves it.
            const whole = Math.ceil(memory.size / PAGE_SIZE) * PAGE_SIZE;
            for (const file of [memory, disk]) file.truncate(whole);
            const [one, other] = [memory.takeChanges(), disk.takeChanges()];
            expect(told(other)).toBe(told(one));
            if (one && random(3) === 0) { memory.undo(one); disk.undo(other!); }
            if (random(4) === 0) disk.settle(String(step));
            if (random(20) === 0) {
                disk.settle(String(step));
                disk = DiskFile.open(disks, key, 3)!;
                expect(disk.point).toBe(String(step));
            }
            expect(disk.size).toBe(memory.size);
            expect(Buffer.from(disk.bytes()).equals(memory.bytes())).toBe(true);
        }
    });

    it('opens at one settled point or the next, wherever the power went', () => {
        for (let left = 0; ; left++) {
            const { power, disks } = disksOf();
            const file = DiskFile.create(disks, key, new Uint8Array([...page(1), ...page(1), ...page(1)]), 'one');
            file.write(page(2), 0);
            file.settle('two');
            file.write(page(3), 0);
            file.write(page(3), 2 * PAGE_SIZE);
            file.write(page(3), 3 * PAGE_SIZE);
            power.left = left;
            let went = false;
            try { file.settle('three'); } catch { went = true; }
            power.left = Infinity;
            const again = DiskFile.open(disks, key)!;
            const held = Array.from({ length: again.size / PAGE_SIZE }, (_, i) => again.page(i)[17]);
            expect(held, `after ${left} writes`).toEqual(again.point === 'two' ? [2, 1, 1] : [3, 1, 3, 3]);
            if (left === 0) expect(again.point).toBe('two');
            if (!went) { expect(again.point).toBe('three'); break; }
        }
    });

    it('is not there until it is whole, nor under another key, nor with a page swapped', () => {
        const { power, disks } = disksOf();
        expect(DiskFile.open(disks, key)).toBeNull();
        DiskFile.create(disks, key, new Uint8Array([...page(1), ...page(2)]), 'old');
        power.left = 1;
        expect(() => DiskFile.create(disks, key, new Uint8Array([...page(3), ...page(4)]), 'new')).toThrow('The power went');
        power.left = Infinity;
        expect(DiskFile.open(disks, key)).toBeNull();

        DiskFile.create(disks, key, new Uint8Array([...page(1), ...page(2)]), 'new');
        expect(DiskFile.open(disks, Uint8Array.from(randomBytes(32)))).toBeNull();
        const slot = disks.pages.size() / 2;
        disks.pages.bytes.copyWithin(0, slot, 2 * slot);
        const swapped = DiskFile.open(disks, key)!;
        expect(swapped.page(1)).toEqual(page(2));
        expect(() => swapped.page(0)).toThrow();
        // Not to be trusted again, so that the next opening starts afresh.
        expect(DiskFile.open(disks, key)).toBeNull();
    });

    it('is kept when the disk only fails to answer once', () => {
        const { disks } = disksOf();
        DiskFile.create(disks, key, new Uint8Array([...page(1), ...page(2)]), 'whole');
        const file = DiskFile.open(disks, key)!;
        const { read } = disks.pages;
        disks.pages.read = () => { throw new Error('The disk did not answer'); };
        expect(() => file.page(0)).toThrow('The disk did not answer');
        disks.pages.read = read;
        expect(file.page(0)).toEqual(page(1));
        expect(DiskFile.open(disks, key)!.page(1)).toEqual(page(2));
    });

    it('runs the engine, keeps its rows, and shows nothing of them on the disk', () => {
        const { disks } = disksOf();
        const empty = new BrowserDatabase(sqlite3);
        empty.exec('CREATE TABLE people (id INTEGER PRIMARY KEY, name TEXT); CREATE INDEX by_name ON people (name)');
        const file = DiskFile.create(disks, key, empty.file.bytes(), 'empty', 8);
        const db = new BrowserDatabase(sqlite3, { file, cacheMb: 0.1 });
        const add = db.prepare('INSERT INTO people (name) VALUES (?)');
        db.transaction(() => { for (let i = 0; i < 5000; i++) add.run(`Made-up Person ${i}`); })();
        file.settle('filled');
        db.exec("DELETE FROM people WHERE id % 2 = 0");
        const found = () => db.prepare("SELECT count(*) AS n, max(name) AS last FROM people").get();
        const before = found();
        file.settle('halved');
        db.close();

        const again = new BrowserDatabase(sqlite3, { file: DiskFile.open(disks, key, 8)! });
        expect(again.prepare("SELECT count(*) AS n, max(name) AS last FROM people").get()).toEqual(before);
        expect(again.pragma('integrity_check', { simple: true })).toBe('ok');
        for (const disk of [disks.pages, ...disks.logs]) {
            expect(Buffer.from(disk.bytes).includes('Made-up')).toBe(false);
            expect(Buffer.from(disk.bytes).includes('SQLite')).toBe(false);
        }
    });
});
