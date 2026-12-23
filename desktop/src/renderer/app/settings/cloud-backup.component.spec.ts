/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CloudBackupComponent, type CloudBackupView } from './cloud-backup.component';

const view = (patch: Partial<CloudBackupView> = {}): CloudBackupView => ({
    available: true, enabled: false, status: null, needs: null, clinicName: null, phone: null,
    lastUploadAt: null, lastError: null, ...patch
});
const zone = { run: (work: () => unknown) => work() };

describe('CloudBackupComponent', () => {
    afterEach(() => { delete (window as any).electron; });

    const create = (data: unknown, dialog: unknown = { open: vi.fn(async () => true) }) =>
        new CloudBackupComponent(data as never, zone as never, dialog as never);

    it('turns on through the server and forgets the typed recovery code', async () => {
        const invoke = vi.fn(async (method: string) =>
            method === 'cloudBackupEnable' ? view({ enabled: true, status: 'pending' }) : view());
        const component = create({ invoke });
        await component.ngOnInit();
        expect(component.showForm).toBe(true);
        Object.assign(component, { clinicName: 'Asha Clinic', phone: '+91 90000 00001', recoveryCode: 'code' });
        await component.enable();
        expect(invoke).toHaveBeenCalledWith('cloudBackupEnable',
            { recoveryCode: 'code', clinicName: 'Asha Clinic', phone: '+91 90000 00001' });
        expect(component.recoveryCode).toBe('');
        expect(component.showForm).toBe(false);
        expect(component.headline).toContain('Waiting for NalamDesk');
    });

    it('uses the desktop bridge and shows its errors', async () => {
        const enable = vi.fn(async () => ({ ok: false, error: 'That is not this clinic\'s current recovery code.' }));
        (window as any).electron = {
            cloudBackup: { status: async () => ({ ok: true, value: view({ enabled: true, status: 'active', needs: 'recovery-code' }) }), enable }
        };
        const component = create({ invoke: vi.fn() });
        await component.ngOnInit();
        expect(component.headline).toContain('recovery code changed');
        expect(component.healthy).toBe(false);
        await component.enable();
        expect(component.error).toContain('not this clinic');
        expect(component.busy).toBe(false);
    });

    it('uploads on request once approved, and shows what happened', async () => {
        const runNow = vi.fn(async () => ({ success: true }));
        const status = vi.fn()
            .mockResolvedValueOnce({ ok: true, value: view({ enabled: true, status: 'active' }) })
            .mockResolvedValue({ ok: true, value: view({ enabled: true, status: 'active', lastUploadAt: '2026-12-23T10:00:00Z' }) });
        (window as any).electron = { backup: { runNow }, cloudBackup: { status } };
        const component = create({ invoke: vi.fn() });
        await component.ngOnInit();
        expect(component.canUpload).toBe(true);
        await component.backUpNow();
        expect(runNow).toHaveBeenCalledOnce();
        expect(component.view?.lastUploadAt).toBe('2026-12-23T10:00:00Z');
        expect(component.uploading).toBe(false);
    });

    it('uploads through the server, and offers it only when an upload can work', async () => {
        const invoke = vi.fn(async (method: string) =>
            method === 'backupRunNow' ? { success: true } : view({ enabled: true, status: 'active' }));
        const component = create({ invoke });
        await component.ngOnInit();
        await component.backUpNow();
        expect(invoke).toHaveBeenCalledWith('backupRunNow');

        for (const patch of [{ status: 'pending' as const }, { status: 'revoked' as const }, { needs: 'replaced' as const }, { enabled: false }]) {
            component.view = view({ enabled: true, status: 'active', ...patch });
            expect(component.canUpload).toBe(false);
        }
    });

    it('stays hidden where the method does not exist, and asks before turning off', async () => {
        const hidden = create({ invoke: vi.fn(async () => { throw new Error('Forbidden'); }) });
        await hidden.ngOnInit();
        expect(hidden.view).toBeNull();

        const invoke = vi.fn(async () => view());
        const component = create({ invoke }, { open: vi.fn(async () => false) });
        await component.disable();
        expect(invoke).not.toHaveBeenCalled();
    });
});
