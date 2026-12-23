import { beforeEach, describe, expect, it, vi } from 'vitest';

// The order the real server starts its parts in; everything behind them is a stand-in.
const order: string[] = [];
let listenError: Error | null = null;

vi.mock('../app', () => ({
    ApiServer: class {
        events = { publish: () => { } };
        registerServiceMethods() { }
        async start() {
            if (listenError) throw listenError;
            order.push('answering');
        }
        async close() { }
    }
}));
vi.mock('../runtime/clinicServices', () => ({
    CLINIC_EVENT_TOPICS: {},
    createClinicServices: () => ({ start: () => order.push('collecting messages'), stop: () => { } })
}));
vi.mock('../runtime/clinicMethods', () => ({
    backupScheduleFollower: () => undefined,
    createBackupMethods: () => ({}),
    createCloudBackup: () => ({}),
    createCloudBackupMethods: () => ({}),
    createCloudMethods: () => ({})
}));
vi.mock('../runtime/serverVersion', () => ({
    createVersionMethods: () => ({}),
    ServerVersionService: class { start() { order.push('checking for releases'); } stop() { } }
}));
vi.mock('../network', () => ({ buildNetworkOptions: () => ({ behindProxy: true }), issueJoinCode: () => ({}) }));
vi.mock('./serving-state', () => ({
    describeServingState: () => '',
    pinOptions: () => ({}),
    readServingState: () => null,
    servingStateFrom: () => ({}),
    writeServingState: () => { }
}));
vi.mock('../../main/services/BackupService', () => ({
    BackupService: class { setCloudTarget() { } initAutomatedBackup() { } stopSchedules() { } }
}));
vi.mock('../../main/services/DatabaseService', () => ({ DatabaseService: class { } }));
vi.mock('../../main/services/SecurityService', () => ({ SecurityService: class { } }));
vi.mock('../../main/services/ProvisioningService', () => ({ ProvisioningService: class { } }));
vi.mock('better-sqlite3-multiple-ciphers', () => ({ default: class { } }));

const { deps } = await import('./server-deps');

const start = () => deps.startServer(
    {} as never, {} as never, {} as never,
    { dataDir: '/unused', port: 0, host: '127.0.0.1' } as never,
    { out: () => { } } as never
);

describe('startServer', () => {
    beforeEach(() => {
        order.length = 0;
        listenError = null;
    });

    it('collects cloud messages and looks for releases only once it is answering', async () => {
        await (await start()).close();
        expect(order).toEqual(['answering', 'collecting messages', 'checking for releases']);
    });

    it('takes no message when it cannot start answering', async () => {
        listenError = new Error('EADDRINUSE');
        await expect(start()).rejects.toThrow('EADDRINUSE');
        expect(order).toEqual([]);
    });
});
