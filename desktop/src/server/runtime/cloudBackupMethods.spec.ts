import { describe, expect, it, vi } from 'vitest';
import { createCloudBackupMethods } from './clinicMethods';

describe('cloud backup methods', () => {
    const admin = { id: 7, role: 'admin' };

    function setup(status: 'pending' | 'active') {
        const cloud = { enable: vi.fn(async () => ({ status })), disable: vi.fn(() => ({ enabled: false })) };
        const backups = { performBackup: vi.fn(async () => undefined) };
        const db = { logAudit: vi.fn() };
        return { methods: createCloudBackupMethods(cloud as never, backups as never, db), cloud, backups, db };
    }

    it('are for administrators only', () => {
        expect(Object.values(setup('active').methods).map((method) => method.access)).toEqual(['admin', 'admin', 'admin']);
    });

    it('records who turned it on and off, and uploads at once only when approved', async () => {
        for (const [status, uploads] of [['pending', 0], ['active', 1]] as const) {
            const { methods, backups, db } = setup(status);
            await methods['cloudBackupEnable']!.run([{}], admin);
            expect(backups.performBackup).toHaveBeenCalledTimes(uploads);
            methods['cloudBackupDisable']!.run([], admin);
            expect(db.logAudit.mock.calls.map((call) => [call[0], call[3]])).toEqual([['CLOUD_BACKUP_ON', 7], ['CLOUD_BACKUP_OFF', 7]]);
        }
    });

    it('records nothing when turning it on fails', async () => {
        const { methods, cloud, db } = setup('active');
        cloud.enable.mockRejectedValue(new Error('wrong code'));
        await expect(methods['cloudBackupEnable']!.run([{}], admin) as Promise<unknown>).rejects.toThrow('wrong code');
        expect(db.logAudit).not.toHaveBeenCalled();
    });
});
