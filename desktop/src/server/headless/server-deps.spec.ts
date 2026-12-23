import { beforeEach, describe, expect, it, vi } from 'vitest';

// The order the real server starts its parts in; everything behind them is a stand-in.
const order: string[] = [];
let listenError: Error | null = null;
let serverOptions: { lock?: { unlock(code: string): Promise<void>; locked: boolean } } = {};
let networkInput: { startsLocked?: boolean } = {};

vi.mock('../app', () => ({
    ApiServer: class {
        constructor(..._args: unknown[]) { serverOptions = (_args[4] ?? {}) as typeof serverOptions; }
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
vi.mock('../network', () => ({
    buildNetworkOptions: (input: typeof networkInput) => { networkInput = input; return { behindProxy: true }; },
    issueJoinCode: () => ({})
}));
vi.mock('./serving-state', () => ({
    describeServingState: () => '',
    pinOptions: () => ({}),
    readServingState: () => null,
    servingStateFrom: () => ({}),
    writeServingState: () => { }
}));
vi.mock('../../main/services/BackupService', () => ({
    BackupService: class { setCloudTarget() { } initAutomatedBackup() { order.push('scheduling backups'); } stopSchedules() { } }
}));
vi.mock('../../main/services/DatabaseService', () => ({ DatabaseService: class { } }));
vi.mock('../../main/services/SecurityService', () => ({ SecurityService: class { } }));
vi.mock('../../main/services/ProvisioningService', () => ({ ProvisioningService: class { } }));
vi.mock('better-sqlite3-multiple-ciphers', () => ({ default: class { } }));

vi.mock('../relay-keys', () => ({
    forgetKeysForHosting: () => order.push('dropping hosted keys'),
    replaceServerKeys: () => { }
}));

const { deps } = await import('./server-deps');

const start = (provider = 'key-file', vault: object = {}, database: object = {}) => deps.startServer(
    vault as never, database as never, {} as never,
    { dataDir: '/unused', dbPath: '/unused/db', port: 0, host: '127.0.0.1', keyProvider: { provider } } as never,
    { out: () => { } } as never
);

describe('startServer', () => {
    beforeEach(() => {
        order.length = 0;
        listenError = null;
    });

    it('collects cloud messages and looks for releases only once it is answering', async () => {
        await (await start()).close();
        expect(order).toEqual(['scheduling backups', 'answering', 'collecting messages', 'checking for releases']);
        expect(serverOptions.lock).toBeUndefined();
        expect(networkInput.startsLocked).toBe(false);
    });

    it('with no stored key, leaves the database alone until the clinic unlocks it', async () => {
        const opened: string[] = [];
        const vault = {
            unlockWithRecoveryCode: async (code: string) => { opened.push(`unlock ${code}`); },
            getDb: () => 'handle',
            closeDb: () => opened.push('closed')
        };
        const database = { setDb: (db: string) => opened.push(`set ${db}`), migrate: async () => { opened.push('migrated'); } };
        const server = await start('clinic', vault, database);
        expect(networkInput.startsLocked).toBe(true);
        expect(order).toEqual(['answering']);
        expect(opened).toEqual([]);

        await serverOptions.lock!.unlock('CODE');
        expect(opened).toEqual(['unlock CODE', 'set handle', 'migrated']);
        expect(order).toEqual(['answering', 'scheduling backups', 'collecting messages', 'checking for releases']);
        expect(serverOptions.lock!.locked).toBe(false);
        await server.close();
    });

    it('stays locked when the database cannot be brought up to date', async () => {
        let closed = 0;
        const vault = { unlockWithRecoveryCode: async () => { }, getDb: () => ({}), closeDb: () => { closed++; } };
        const database = { setDb: () => { }, migrate: async () => { throw new Error('MIGRATION_FAILED'); } };
        await start('clinic', vault, database);

        await expect(serverOptions.lock!.unlock('CODE')).rejects.toThrow('MIGRATION_FAILED');
        expect(serverOptions.lock!.locked).toBe(true);
        expect(closed).toBe(1);
        expect(order).toEqual(['answering']);
    });

    it('drops a clinic\'s keys on our hosting, once the database is open', async () => {
        vi.stubEnv('NALAMDESK_HOSTED', '1');
        await (await start()).close();
        expect(order[0]).toBe('dropping hosted keys');

        order.length = 0;
        const vault = { unlockWithRecoveryCode: async () => { }, getDb: () => ({}), closeDb: () => { } };
        const database = { setDb: () => { }, migrate: async () => { order.push('migrated'); } };
        const server = await start('clinic', vault, database);
        expect(order).toEqual(['answering']);
        await serverOptions.lock!.unlock('CODE');
        expect(order.slice(1, 3)).toEqual(['migrated', 'dropping hosted keys']);
        await server.close();
        vi.unstubAllEnvs();
    });

    it('takes no message when it cannot start answering', async () => {
        listenError = new Error('EADDRINUSE');
        await expect(start()).rejects.toThrow('EADDRINUSE');
        expect(order).toEqual(['scheduling backups']);
    });
});
