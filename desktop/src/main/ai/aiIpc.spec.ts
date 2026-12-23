import { describe, expect, it, vi } from 'vitest';
import { registerAiIpc } from './aiIpc';

const longNotes = 'burning and tingling sensation in both feet for the last two weeks which is worse at night and disturbs sleep, '
    + 'no weakness, no ulcers';

function harness(role: string | null, installed = true) {
    const handlers = new Map<string, (...args: any[]) => any>();
    const addon = {
        status: vi.fn(() => ({ installed })),
        installed: vi.fn(() => installed ? { server: 's', model: 'm' } : null),
        startInstall: vi.fn(),
        cancel: vi.fn(async () => undefined),
        remove: vi.fn(async () => undefined)
    };
    const server = { complete: vi.fn(async () => 'burning and tingling in both feet, worse at night.'), stop: vi.fn(async () => undefined) };
    const getVisits = vi.fn(async () => Array.from({ length: 7 }, (_, i) => ({ id: i + 1, diagnosis: 'Neuropathy', symptoms: longNotes })));
    const audit = vi.fn();
    let user = role ? { id: 3, role } : null;
    const registered = registerAiIpc({
        ipcMain: { handle: (channel, listener) => handlers.set(channel, listener) },
        dir: '/unused', currentUser: () => user, getVisits, audit, addon: addon as any, server
    });
    const invoke = async (channel: string, ...args: any[]) => handlers.get(channel)!({}, ...args);
    return { invoke, addon, server, getVisits, audit, registered, signOut: () => { user = null; } };
}

describe('AI add-on IPC', () => {
    it('lets only an admin download or remove it', async () => {
        for (const role of ['doctor', 'nurse', 'receptionist', null]) {
            const { invoke, addon } = harness(role);
            await expect(invoke('ai:install')).rejects.toThrow(role ? 'Forbidden' : 'Unauthorized');
            await expect(invoke('ai:remove')).rejects.toThrow();
            await expect(invoke('ai:cancel')).rejects.toThrow();
            expect(addon.startInstall).not.toHaveBeenCalled();
            expect(addon.remove).not.toHaveBeenCalled();
        }
        const { invoke, addon, server, audit } = harness('admin');
        await invoke('ai:install');
        await invoke('ai:remove');
        expect(addon.startInstall).toHaveBeenCalled();
        expect(server.stop).toHaveBeenCalled();
        expect(audit).toHaveBeenCalledWith(3, 'Removed the AI add-on');
    });

    it('summarises the latest visits for a clinician, one question per visit', async () => {
        const { invoke, server, getVisits } = harness('doctor');

        const summary = await invoke('ai:summariseVisits', 12);

        expect(getVisits).toHaveBeenCalledWith(12);
        expect(summary.totalVisits).toBe(7);
        expect(summary.visits).toHaveLength(5);
        expect(summary.visits[0]).toMatchObject({ diagnosis: 'Neuropathy', summary: 'burning and tingling in both feet, worse at night.' });
        expect(server.complete).toHaveBeenCalledTimes(5);
    });

    it('refuses other roles, a bad patient and a missing add-on without reading the record', async () => {
        const nurse = harness('nurse');
        await expect(nurse.invoke('ai:summariseVisits', 12)).rejects.toThrow('Forbidden');
        const doctor = harness('doctor');
        await expect(doctor.invoke('ai:summariseVisits', '1; drop')).rejects.toThrow('patient');
        const missing = harness('doctor', false);
        await expect(missing.invoke('ai:summariseVisits', 12)).rejects.toThrow('not installed');
        for (const h of [nurse, doctor, missing]) expect(h.getVisits).not.toHaveBeenCalled();
    });

    it('does not read the record for someone who signed out while waiting', async () => {
        const { invoke, getVisits, signOut } = harness('doctor');
        const pending = invoke('ai:summariseVisits', 12);
        signOut();
        await expect(pending).rejects.toThrow('Unauthorized');
        expect(getVisits).not.toHaveBeenCalled();
    });
});
