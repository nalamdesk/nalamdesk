import { describe, expect, it, vi } from 'vitest';
import type { Operations } from './protocol';
import { STOPPED, stopOnTrap } from './traps';

const trap = () => new WebAssembly.RuntimeError('Unreachable code should not be executed');
const request = (op: keyof Operations) => ({ op });

describe('stopOnTrap', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    it('runs making a clinic again after one trap', async () => {
        const run = vi.fn().mockRejectedValueOnce(trap()).mockResolvedValue('made');
        const guarded = stopOnTrap(run);
        await expect(guarded(request('start'))).resolves.toBe('made');
        expect(run).toHaveBeenCalledTimes(2);
        await expect(guarded(request('standing'))).resolves.toBe('made');
    });

    it('asks for a reload, and runs nothing more, after a trap anywhere else', async () => {
        const run = vi.fn().mockRejectedValue(trap());
        const guarded = stopOnTrap(run);
        await expect(guarded(request('call'))).rejects.toThrow(STOPPED);
        await expect(guarded(request('start'))).rejects.toThrow(STOPPED);
        expect(run).toHaveBeenCalledTimes(1);
    });

    it('gives up on a second trap', async () => {
        const run = vi.fn().mockRejectedValue(trap());
        await expect(stopOnTrap(run)(request('restore'))).rejects.toThrow(STOPPED);
        expect(run).toHaveBeenCalledTimes(2);
    });

    it('leaves an ordinary refusal as it is', async () => {
        const run = vi.fn().mockRejectedValue(new Error('Signing up needs an invitation'));
        const guarded = stopOnTrap(run);
        await expect(guarded(request('start'))).rejects.toThrow('needs an invitation');
        await expect(guarded(request('start'))).rejects.toThrow('needs an invitation');
        expect(run).toHaveBeenCalledTimes(2);
    });
});
