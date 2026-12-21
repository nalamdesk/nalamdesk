import { describe, expect, it } from 'vitest';
import { ConcurrencyLimit } from './ConcurrencyLimit';

function deferred<T = void>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}

const tick = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

describe('ConcurrencyLimit', () => {
    it('rejects a max below one', () => {
        expect(() => new ConcurrencyLimit(0)).toThrow();
        expect(() => new ConcurrencyLimit(1.5)).toThrow();
    });

    it('runs up to max at once and starts the next in order as each finishes', async () => {
        const limit = new ConcurrencyLimit(2);
        const gates = [deferred(), deferred(), deferred(), deferred()];
        const started: number[] = [];
        const runs = gates.map((gate, i) => limit.run(async () => { started.push(i); await gate.promise; return i; }));
        await tick();
        expect(started).toEqual([0, 1]);
        expect(limit.running).toBe(2);
        expect(limit.queued).toBe(2);
        gates[1]!.resolve();
        await tick();
        expect(started).toEqual([0, 1, 2]);
        gates[0]!.resolve();
        gates[2]!.resolve();
        gates[3]!.resolve();
        expect(await Promise.all(runs)).toEqual([0, 1, 2, 3]);
        expect(limit.running).toBe(0);
        expect(limit.queued).toBe(0);
    });

    it('frees the slot when a task throws', async () => {
        const limit = new ConcurrencyLimit(1);
        const failing = limit.run(async () => { throw new Error('boom'); });
        const next = limit.run(async () => 'ok');
        await expect(failing).rejects.toThrow('boom');
        await expect(next).resolves.toBe('ok');
        expect(limit.running).toBe(0);
    });
});
