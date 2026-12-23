import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseService } from '../main/services/DatabaseService';
import { TestDatabase } from '../main/testing/TestDatabase';
import { DEVICE_HEADER } from '../shared/protocol';
import { ApiServer } from './app';
import { ServerLock } from './server-lock';

delete process.env['JWT_SECRET'];

const CODE = 'AAAAAAAA-BBBBBBBB-CCCCCCCC-DDDDDDDD';
const PASSWORD = 'correct horse battery staple';

describe('a server that starts locked', () => {
    let root: string;
    let database: TestDatabase | null;
    let service: DatabaseService;
    let server: ApiServer;
    let lock: ServerLock;
    let attempts: string[];

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'nalamdesk-locked-'));
        fs.writeFileSync(path.join(root, 'index.html'), '<title>NalamDesk</title>');
        database = null;
        attempts = [];
        service = new DatabaseService();
        lock = new ServerLock(async (code) => {
            attempts.push(code);
            if (code !== CODE) throw new Error('INVALID_RECOVERY_CODE');
            database = new TestDatabase(path.join(root, 'live.db'));
            service.setDb(database);
            await service.migrate({ skipBackup: true });
            await service.ensureAdminUser(PASSWORD);
        });
        server = new ApiServer(service, root, undefined, undefined, { requireDevice: true, lock });
    });

    afterEach(async () => {
        await server.close();
        database?.close();
        fs.rmSync(root, { recursive: true, force: true });
    });

    const post = (url: string, payload: unknown = {}, headers: Record<string, string> = {}, remoteAddress?: string) =>
        server.inject({ method: 'POST', url, payload: payload as any, remoteAddress, headers: { 'content-type': 'application/json', ...headers } });
    const unlock = (recoveryCode: unknown, from?: string) => post('/api/server/unlock', { recoveryCode }, {}, from);
    const hello = async () => (await server.inject('/api/server/hello')).json();

    it('says it is locked and serves its pages', async () => {
        expect(await hello()).toMatchObject({ product: 'nalamdesk-server', locked: true });
        expect((await server.inject('/')).body).toContain('NalamDesk');
    });

    it('refuses every other API route, however its path is written', async () => {
        for (const url of ['/api/auth/login', '/api/auth/refresh', '/api/devices/join', '/api/ipc/getPatients', '/api/auth/logout',
            '/api/admin/join-codes', '/%61pi/ipc/getPatients']) {
            const res = await post(url, []);
            expect(res.statusCode, url).toBe(503);
            expect(res.json(), url).toEqual({ error: 'SERVER_LOCKED' });
        }
        expect((await server.inject('/api/events')).statusCode).toBe(503);
    });

    it('opens with the recovery code, typed in any case, and then serves the clinic', async () => {
        expect((await unlock(` ${CODE.toLowerCase()} `)).json()).toEqual({ locked: false });
        expect(await hello()).toMatchObject({ locked: false });

        const code = server.issueJoinCode({ createdBy: null }).code;
        const joined = (await post('/api/devices/join', { code, name: 'Front desk' })).json();
        const signIn = await post('/api/auth/login', { username: 'admin', password: PASSWORD }, { [DEVICE_HEADER]: joined.deviceToken });
        expect(signIn.statusCode).toBe(200);
        expect(service.getAuditLogs(20).map((row: any) => row.action)).toContain('VAULT_UNLOCK');

        // Already open: nothing is tried again.
        expect((await unlock('wrong')).json()).toEqual({ locked: false });
        expect(attempts).toEqual([CODE]);
    });

    it('stays locked on a wrong or missing code and limits how often one address may try', async () => {
        expect((await unlock(undefined)).statusCode).toBe(400);
        expect((await unlock('X'.repeat(200))).statusCode).toBe(400);
        expect(attempts).toEqual([]);
        for (let i = 0; i < 5; i++) expect((await unlock('wrong', '10.0.0.9')).json()).toEqual({ error: 'INVALID_RECOVERY_CODE' });
        const limited = await unlock(CODE, '10.0.0.9');
        expect(limited.statusCode).toBe(429);
        expect(limited.headers['retry-after']).toBeDefined();
        expect(await hello()).toMatchObject({ locked: true });
        // Another address still can.
        expect((await unlock(CODE, '10.0.0.10')).statusCode).toBe(200);
    });

    it('costs no try to be turned away while another attempt runs', async () => {
        let fail!: (error: Error) => void;
        const slow = new ApiServer(service, root, undefined, undefined,
            { lock: new ServerLock(() => new Promise<void>((_resolve, reject) => { fail = reject; })) });
        const attempt = () => slow.inject({ method: 'POST', url: '/api/server/unlock', payload: { recoveryCode: CODE }, remoteAddress: '10.0.0.9' });
        const first = attempt().then((res) => res);
        await vi.waitFor(() => expect(fail).toBeDefined());
        for (let i = 0; i < 8; i++) expect((await attempt()).statusCode).toBe(409);
        fail(new Error('INVALID_RECOVERY_CODE'));
        expect((await first).statusCode).toBe(401);
        const next = attempt().then((res) => res);
        await new Promise((resolve) => setTimeout(resolve, 20));
        fail(new Error('INVALID_RECOVERY_CODE'));
        expect((await next).statusCode).toBe(401);
        await slow.close();
    });

    it('runs one attempt at a time', async () => {
        let release!: () => void;
        const slow = new ServerLock(() => new Promise<void>((resolve) => { release = resolve; }));
        const first = slow.unlock(CODE);
        await expect(slow.unlock(CODE)).rejects.toThrow('UNLOCK_IN_PROGRESS');
        expect(slow.locked).toBe(true);
        release();
        await first;
        expect(slow.locked).toBe(false);
    });

    it('answers a failure to open without saying why', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const broken = new ApiServer(service, root, undefined, undefined,
            { lock: new ServerLock(async () => { throw new Error('/var/lib/nalamdesk/nalamdesk.db is corrupt'); }) });
        const res = await broken.inject({ method: 'POST', url: '/api/server/unlock', payload: { recoveryCode: CODE } });
        expect(res.statusCode).toBe(500);
        expect(res.json()).toEqual({ error: 'UNLOCK_FAILED' });
        await broken.close();
        error.mockRestore();
    });

    it('has no unlock route or locked flag when the server stores its key', async () => {
        const open = new ApiServer({} as any, root);
        expect((await open.inject('/api/server/hello')).json()).not.toHaveProperty('locked');
        expect((await open.inject({ method: 'POST', url: '/api/server/unlock', payload: {} })).statusCode).toBe(404);
        await open.close();
    });
});
