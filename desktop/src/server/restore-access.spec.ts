import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseService } from '../main/services/DatabaseService';
import { TestDatabase } from '../main/testing/TestDatabase';
import { ApiServer } from './app';
import { closeAccessAfterRestore, removedComputers } from './auth-store';
import { DEVICE_HEADER } from '../shared/protocol';

// These specs exercise the vault-held signing key, not the env override.
delete process.env['JWT_SECRET'];

const PASSWORD = 'correct horse battery staple';

describe('access after a restore', () => {
    let root: string;
    let database: TestDatabase;
    let service: DatabaseService;
    let server: ApiServer;

    beforeEach(async () => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'nalamdesk-restore-access-'));
        database = new TestDatabase(path.join(root, 'live.db'));
        service = new DatabaseService();
        service.setDb(database);
        await service.migrate({ skipBackup: true });
        await service.ensureAdminUser(PASSWORD);
        server = new ApiServer(service, os.tmpdir(), undefined, undefined, { requireDevice: true });
    });

    afterEach(async () => {
        await server.close();
        database.close();
        fs.rmSync(root, { recursive: true, force: true });
    });

    const post = (url: string, payload: unknown, headers: Record<string, string> = {}) =>
        server.inject({ method: 'POST', url, payload: payload as any, headers: { 'content-type': 'application/json', ...headers } });

    async function join(name: string) {
        const res = await post('/api/devices/join', { code: server.issueJoinCode({ createdBy: null }).code, name });
        expect(res.statusCode).toBe(200);
        return res.json() as { deviceId: string; deviceToken: string };
    }

    const signIn = (deviceToken: string) =>
        post('/api/auth/login', { username: 'admin', password: PASSWORD }, { [DEVICE_HEADER]: deviceToken });

    /** A copy of the database as a backup made now would hold it. */
    function snapshot(name: string): string {
        const file = path.join(root, `${name}.db`);
        database.exec(`VACUUM INTO '${file}'`);
        return file;
    }

    /** What BackupService.restoreLocalBackup does around swapping the files. */
    function restore(file: string): void {
        const removed = removedComputers(database);
        database.close();
        const next = path.join(root, `restored-${path.basename(file)}`);
        fs.copyFileSync(file, next);
        database = new TestDatabase(next);
        service.setDb(database);
        closeAccessAfterRestore(database, removed);
        server.authStore!.clearCache();
    }

    it('keeps a computer removed after restoring a backup made before its removal', async () => {
        const lost = await join('Lost laptop');
        const kept = await join('Front desk');
        const backup = snapshot('before-removal');
        expect(server.revokeDevice(lost.deviceId, 1)).toBe(true);

        restore(backup);

        expect((await signIn(lost.deviceToken)).json()).toEqual({ error: 'DEVICE_NOT_JOINED' });
        expect((await signIn(kept.deviceToken)).statusCode).toBe(200);
        expect(server.authStore!.getDevice(lost.deviceId)).toMatchObject({ name: 'Lost laptop' });
        expect(server.authStore!.getDevice(lost.deviceId)!.revokedAt).not.toBeNull();
    });

    it('remembers a removal through a restore of a backup that never saw the computer', async () => {
        const empty = snapshot('before-join');
        const lost = await join('Lost laptop');
        const withComputer = snapshot('after-join');
        server.revokeDevice(lost.deviceId, 1);

        restore(empty);
        restore(withComputer);

        expect((await signIn(lost.deviceToken)).statusCode).toBe(401);
    });

    it('ends every session and waiting join code, and replaces the signing key', async () => {
        const computer = await join('Front desk');
        const session = (await signIn(computer.deviceToken)).json() as { token: string; refreshToken: string };
        const waiting = server.issueJoinCode({ createdBy: null }).code;
        const signingKey = () => (database.prepare("SELECT value FROM server_secrets WHERE name = 'session_signing_key'").get() as any)?.value;
        const before = signingKey();

        restore(snapshot('signed-in'));

        const headers = { [DEVICE_HEADER]: computer.deviceToken };
        const call = await post('/api/ipc/getQueue', [], { ...headers, authorization: `Bearer ${session.token}` });
        expect(call.statusCode).toBe(401);
        expect((await post('/api/auth/refresh', { refreshToken: session.refreshToken }, headers)).statusCode).toBe(401);
        expect((await post('/api/devices/join', { code: waiting, name: 'Late' })).statusCode).toBe(401);
        expect((await signIn(computer.deviceToken)).statusCode).toBe(200);
        expect(signingKey()).not.toBe(before);
    });

    it('leaves a database from before computers could join untouched', () => {
        const old = new TestDatabase();
        expect(removedComputers(old)).toEqual([]);
        expect(() => closeAccessAfterRestore(old, [])).not.toThrow();
        old.close();
    });
});
