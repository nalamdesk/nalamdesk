import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Operations } from './protocol';
import { RecordsClient } from './records-client';
import { STOPPED, stopOnTrap, Trapped } from './traps';

const trap = () => new WebAssembly.RuntimeError('Unreachable code should not be executed');

vi.spyOn(console, 'error').mockImplementation(() => undefined);

describe('stopOnTrap', () => {
    it('takes nothing more after a trap', async () => {
        const run = vi.fn().mockRejectedValueOnce(trap()).mockResolvedValue('done');
        const guarded = stopOnTrap(run);
        await expect(guarded('start')).rejects.toBeInstanceOf(Trapped);
        await expect(guarded('standing')).rejects.toThrow(STOPPED);
        expect(run).toHaveBeenCalledTimes(1);
    });

    it('leaves an ordinary refusal as it is', async () => {
        const run = vi.fn().mockRejectedValue(new Error('Signing up needs an invitation'));
        const guarded = stopOnTrap(run);
        await expect(guarded('start')).rejects.toThrow('needs an invitation');
        await expect(guarded('start')).rejects.toThrow('needs an invitation');
        expect(run).toHaveBeenCalledTimes(2);
    });
});

/** A worker that answers each request with what `answer` says for it. */
function workers(answer: (worker: number, op: keyof Operations) => object) {
    const made: { terminated: boolean; ops: string[] }[] = [];
    vi.stubGlobal('Worker', class {
        onmessage?: (event: { data: object }) => void;
        private readonly self = { terminated: false, ops: [] as string[] };
        private readonly number: number;
        constructor() { this.number = made.push(this.self); }
        postMessage({ id, op }: { id: number; op: keyof Operations }) {
            this.self.ops.push(op);
            queueMicrotask(() => this.onmessage?.({ data: { id, ...answer(this.number, op) } }));
        }
        terminate() { this.self.terminated = true; }
    });
    return made;
}

describe('RecordsClient after a trap', () => {
    afterEach(() => vi.unstubAllGlobals());
    const trapped = { error: STOPPED, trapped: true };
    const arg = {} as Operations['start']['arg'];

    it('makes the clinic again in a new worker', async () => {
        const made = workers((worker) => worker === 1 ? trapped : { value: 'made' });
        await expect(new RecordsClient('w.js').request('start', arg)).resolves.toBe('made');
        expect(made).toEqual([{ terminated: true, ops: ['start'] }, { terminated: false, ops: ['start'] }]);
    });

    it('gives up on a second trap', async () => {
        const made = workers(() => trapped);
        await expect(new RecordsClient('w.js').request('restore', arg as never)).rejects.toThrow(STOPPED);
        expect(made).toHaveLength(2);
    });

    it('runs nothing else again', async () => {
        const made = workers(() => trapped);
        await expect(new RecordsClient('w.js').request('signOut', undefined)).rejects.toThrow(STOPPED);
        expect(made).toHaveLength(1);
    });
});
