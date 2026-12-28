import { describe, expect, it } from 'vitest';
import { MemoryFile, PAGE_SIZE } from './page-file';

const page = (value: number) => new Uint8Array(PAGE_SIZE).fill(value);
const filled = (...values: number[]) => {
    const file = new MemoryFile();
    values.forEach((value, i) => file.write(page(value), i * PAGE_SIZE));
    return file;
};

describe('PageFile', () => {
    it('reports only the pages whose content changed, with what they held', () => {
        const file = filled(1, 2, 3);
        file.record();
        file.write(page(2), PAGE_SIZE);      // rewritten as it was
        file.write(page(9), 2 * PAGE_SIZE);  // changed
        file.write(page(4), 3 * PAGE_SIZE);  // new
        const changes = file.takeChanges()!;
        expect(changes.pages.map((p) => p.page)).toEqual([2, 3]);
        expect(changes.pages[0].before).toEqual(page(3));
        expect(changes.pages[1].before).toBeNull();
        expect([changes.sizeBefore, changes.sizeAfter]).toEqual([3 * PAGE_SIZE, 4 * PAGE_SIZE]);
    });

    it('returns null when nothing changed', () => {
        const file = filled(1);
        file.record();
        file.write(page(1), 0);
        expect(file.takeChanges()).toBeNull();
    });

    it('undoes writes, growth and shrinking', () => {
        const file = filled(1, 2, 3);
        const before = file.bytes().slice();
        for (const save of [
            () => { file.write(page(7), 0); file.write(page(8), 5 * PAGE_SIZE); },
            () => file.truncate(PAGE_SIZE),
            () => { file.truncate(0); file.write(page(6), 0); }
        ]) {
            file.record();
            save();
            file.undo(file.takeChanges()!);
            expect(file.bytes()).toEqual(before);
        }
    });

    it('reads a gap left by writing past the end as zeroes, not as old content', () => {
        const file = filled(5, 5, 5);
        file.truncate(PAGE_SIZE);
        file.write(page(6), 2 * PAGE_SIZE);
        expect(file.page(1)).toEqual(page(0));
    });

    it('refuses to record two saves at once', () => {
        const file = filled(1);
        file.record();
        expect(() => file.record()).toThrow('already being recorded');
    });
});
