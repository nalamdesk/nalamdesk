/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerVersionStatus } from '../../../shared/server-version';
import { localInputValue, ServerVersionComponent } from './server-version.component';

const status = (patch: Partial<ServerVersionStatus> = {}): ServerVersionStatus => ({
    current: '0.0.16', hosting: 'hosted', available: null, scheduled: null, last: null,
    install: null, checkEnabled: false, checkLocked: false, checkedAt: null, ...patch
});
const next = { version: '0.0.17', notes: 'Faster search.', notesUrl: null, security: false, deadline: '2099-01-10T00:00:00Z' };

describe('ServerVersionComponent', () => {
    let data: { invoke: ReturnType<typeof vi.fn> };
    let dialog: { open: ReturnType<typeof vi.fn> };
    let toast: { success: ReturnType<typeof vi.fn> };
    let component: ServerVersionComponent;
    const settle = () => new Promise((resolve) => setTimeout(resolve));

    beforeEach(async () => {
        data = { invoke: vi.fn(async () => status({ available: next })) };
        dialog = { open: vi.fn(async () => true) };
        toast = { success: vi.fn() };
        component = new ServerVersionComponent(data as never, dialog as never, toast as never);
        component.ngOnInit();
        await settle();
        data.invoke.mockClear();
    });

    it('limits the chosen time to before the deadline', () => {
        expect(component.max).toBe(localInputValue(new Date(next.deadline)));
        expect(component.min <= component.max).toBe(true);
    });

    it('upgrades now only after the admin confirms', async () => {
        dialog.open.mockResolvedValueOnce(false);
        await component.upgradeNow();
        expect(data.invoke).not.toHaveBeenCalled();
        await component.upgradeNow();
        expect(data.invoke).toHaveBeenCalledWith('serverUpgradeRequest', { version: '0.0.17' });
    });

    it('sends the chosen local time as an exact moment', async () => {
        component.at = '2098-12-31T22:30';
        await component.schedule();
        expect(data.invoke).toHaveBeenCalledWith('serverUpgradeRequest',
            { version: '0.0.17', at: new Date('2098-12-31T22:30').toISOString() });
    });

    it('cancels a scheduled upgrade', async () => {
        await component.cancel();
        expect(data.invoke).toHaveBeenCalledWith('serverUpgradeCancel');
    });

    it('shows why a request was refused', async () => {
        data.invoke.mockRejectedValueOnce(new Error('Choose a time before the deadline.'));
        component.at = '2099-02-01T00:00';
        await component.schedule();
        expect(component.error).toBe('Choose a time before the deadline.');
        expect(component.busy).toBe(false);
    });

    it('says in plain words how the last change ended', () => {
        const at = '2026-12-20T00:00:00Z';
        expect(component.lastText({ version: '0.0.16', outcome: 'changed', at })).toBe('Changed to 0.0.16.');
        expect(component.lastText({ version: '0.0.17', outcome: 'returned', at })).toContain('put back as they were');
        expect(component.lastText({ version: '0.0.17', outcome: 'failed', at })).toContain('We have been told');
    });

    it('gives a self-hosted admin the steps for their install, after a backup', async () => {
        component.status = status({ hosting: 'self', install: 'deb', available: next, checkEnabled: true });
        expect(component.steps).toContain('apt install');
        await component.backUpNow();
        expect(data.invoke).toHaveBeenCalledWith('backupRunNow');
        expect(toast.success).toHaveBeenCalled();
    });

    it('keeps the checkbox showing what the server says', async () => {
        data.invoke.mockRejectedValueOnce(new Error('offline'));
        component.status = status({ hosting: 'self', checkEnabled: true });
        const box = { checked: false } as HTMLInputElement;
        await component.setCheck({ target: box } as never);
        expect(data.invoke).toHaveBeenCalledWith('serverUpdateCheckSet', { enabled: false });
        expect(box.checked).toBe(true);
    });
});
