import { describe, expect, it, vi } from 'vitest';
import { unattended } from './unattended';

const ports = () => {
    const removed = vi.fn();
    const slept = vi.fn();
    return {
        removed, slept,
        tray: vi.fn(() => removed),
        stayAwake: vi.fn(() => slept),
        openAtLogin: vi.fn()
    };
};

describe('running with no one at the computer', () => {
    it('keeps one icon and one wake lock while this is a clinic computer', () => {
        const at = ports();
        const keep = unattended(at);
        expect(keep.on).toBe(false);
        keep.hold(true);
        keep.hold(true);
        expect(keep.on).toBe(true);
        expect([at.tray.mock.calls.length, at.stayAwake.mock.calls.length]).toEqual([1, 1]);
        expect(at.openAtLogin).toHaveBeenLastCalledWith(true);
        keep.hold(false);
        expect(keep.on).toBe(false);
        expect([at.removed.mock.calls.length, at.slept.mock.calls.length]).toEqual([1, 1]);
        expect(at.openAtLogin).toHaveBeenLastCalledWith(false);
    });

    it('can still take the icon away when the computer cannot be kept awake', () => {
        const at = ports();
        at.stayAwake.mockImplementation(() => { throw new Error('not here'); });
        const keep = unattended(at);
        expect(() => keep.hold(true)).toThrow('not here');
        keep.hold(false);
        expect([keep.on, at.removed.mock.calls.length]).toEqual([false, 1]);
    });

    it('stops starting at login a computer that is not a clinic computer', () => {
        const at = ports();
        unattended(at).hold(false);
        expect(at.tray).not.toHaveBeenCalled();
        expect(at.openAtLogin).toHaveBeenCalledWith(false);
    });
});
