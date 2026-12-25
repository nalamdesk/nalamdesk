import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseService } from '../main/services/DatabaseService';
import { TestDatabase } from '../main/testing/TestDatabase';
import { DEVICE_HEADER } from '../shared/protocol';
import { ApiServer } from './app';
import type { AccountOptions } from './account-routes';

delete process.env['JWT_SECRET'];

const PASSWORD = 'correct horse battery staple';
const NEXT = 'another long admin password';

describe('account changes on NalamDesk Server', () => {
    let root: string;
    let database: TestDatabase;
    let service: DatabaseService;
    let server: ApiServer;
    let recovery: { made: number; confirmed: string[] };
    let device: string;

    const accounts = (): AccountOptions => ({
        recovery: {
            regenerate: async () => `CODE-${++recovery.made}`,
            confirm: async (code) => {
                if (code !== `CODE-${recovery.made}`) throw new Error('INVALID_RECOVERY_ACK');
                recovery.confirmed.push(code);
            }
        }
    });
    const serve = (options: AccountOptions | undefined) =>
        new ApiServer(service, root, undefined, undefined, { requireDevice: true, ...(options ? { accounts: options } : {}) });

    beforeEach(async () => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'nalamdesk-accounts-'));
        database = new TestDatabase(path.join(root, 'live.db'));
        service = new DatabaseService();
        service.setDb(database);
        await service.migrate({ skipBackup: true });
        await service.ensureAdminUser(PASSWORD);
        await service.saveUser({ username: 'desk', password: 'desk-pass', role: 'receptionist', name: 'Front Desk' });
        recovery = { made: 0, confirmed: [] };
        server = serve(accounts());
        device = await join();
    });

    afterEach(async () => {
        await server.close();
        database.close();
        fs.rmSync(root, { recursive: true, force: true });
    });

    const post = (url: string, payload: unknown, token?: string, deviceToken = device) =>
        server.inject({
            method: 'POST', url, payload: payload as any,
            headers: {
                'content-type': 'application/json',
                [DEVICE_HEADER]: deviceToken,
                ...(token ? { authorization: `Bearer ${token}` } : {})
            }
        });

    async function join(): Promise<string> {
        const code = server.issueJoinCode({ createdBy: null }).code;
        const res = await server.inject({ method: 'POST', url: '/api/devices/join', payload: { code, name: 'Front desk' } });
        return res.json().deviceToken;
    }

    async function signIn(username = 'admin', password = PASSWORD) {
        const res = await post('/api/auth/login', { username, password });
        return { status: res.statusCode, ...res.json() } as any;
    }

    const stillSignedIn = async (token: string) => (await post('/api/ipc/getDoctors', [], token)).statusCode === 200;
    const userId = (username: string) => Number((service.getUserByUsername(username) as any).id);
    const actions = () => service.getAuditLogs(50).map((row: any) => row.action);

    it('lets a person change their own password and stay signed in here, not elsewhere', async () => {
        const here = await signIn();
        const elsewhere = await signIn();

        const res = await post('/api/auth/password', { currentPassword: PASSWORD, newPassword: NEXT }, here.token);
        expect(res.json()).toEqual({ success: true });
        expect(await stillSignedIn(here.token)).toBe(true);
        expect((await post('/api/auth/refresh', { refreshToken: here.refreshToken })).statusCode).toBe(200);
        expect(await stillSignedIn(elsewhere.token)).toBe(false);
        expect((await signIn()).status).toBe(401);
        expect((await signIn('admin', NEXT)).status).toBe(200);
        expect(actions()).toContain('LOGIN_PASSWORD_CHANGE');
    });

    it('asks an admin for a longer password than others', async () => {
        const admin = await signIn();
        const short = await post('/api/auth/password', { currentPassword: PASSWORD, newPassword: 'short-one' }, admin.token);
        expect(short.statusCode).toBe(400);
        expect(short.json()).toEqual({ error: 'PASSWORD_TOO_SHORT' });

        const desk = await signIn('desk', 'desk-pass');
        const ok = await post('/api/auth/password', { currentPassword: 'desk-pass', newPassword: 'short-one' }, desk.token);
        expect(ok.statusCode).toBe(200);
    });

    it('refuses a wrong current password without ending the session, and only so often', async () => {
        const admin = await signIn();
        for (let i = 0; i < 5; i++) {
            const res = await post('/api/auth/password', { currentPassword: 'wrong', newPassword: NEXT }, admin.token);
            expect(res.statusCode).toBe(400);
            expect(res.json()).toEqual({ error: 'INVALID_CREDENTIALS' });
        }
        const limited = await post('/api/auth/password', { currentPassword: PASSWORD, newPassword: NEXT }, admin.token);
        expect(limited.statusCode).toBe(429);
        expect(await stillSignedIn(admin.token)).toBe(true);
    });

    it('checks no more passwords when they are sent all at once', async () => {
        const admin = await signIn();
        const guess = (password: string) => post('/api/admin/recovery-code', { password }, admin.token);
        const answers = await Promise.all([...Array.from({ length: 19 }, () => guess('wrong')), guess(PASSWORD)]);

        const statuses = answers.map((res) => res.statusCode);
        expect(statuses.filter((status) => status === 400)).toHaveLength(5);
        expect(statuses.filter((status) => status === 429)).toHaveLength(15);
        expect(recovery.made).toBe(0);
    });

    it('counts sign-ins sent together before checking their passwords', async () => {
        const answers = await Promise.all([
            ...Array.from({ length: 30 }, () => post('/api/auth/login', { username: 'admin', password: 'wrong' })),
            post('/api/auth/login', { username: 'admin', password: PASSWORD })
        ]);

        const statuses = answers.map((res) => res.statusCode);
        expect(statuses.filter((status) => status === 401)).toHaveLength(5);
        expect(statuses.filter((status) => status === 429)).toHaveLength(26);
        // Someone else signs in meanwhile.
        expect((await signIn('desk', 'desk-pass')).status).toBe(200);
    });

    it('offers no other way to test a password over the API', async () => {
        const admin = await signIn();
        const res = await post('/api/ipc/validateUser', ['admin', PASSWORD], admin.token);
        expect(res.statusCode).toBe(404);
    });

    it('asks for the admin password before anyone becomes an admin', async () => {
        const admin = await signIn();
        const save = (user: Record<string, unknown>) => post('/api/ipc/saveUser', [user], admin.token);
        const orgAdmin = () => (service.getUserByUsername('desk') as any).org_admin;
        const second = { username: 'second', password: 'second-admin-password', role: 'admin', name: 'Second Admin' };

        expect((await save(second)).json()).toEqual({ error: 'ADMIN_PASSWORD_REQUIRED' });
        expect((await save({ ...second, adminPassword: 'wrong' })).json()).toEqual({ error: 'INVALID_CREDENTIALS' });
        expect((await save({ ...second, password: 'abcdef', adminPassword: PASSWORD })).json()).toEqual({ error: 'PASSWORD_TOO_SHORT' });
        const desk = { id: userId('desk'), role: 'admin', name: 'Front Desk', active: 1 };
        expect((await save(desk)).json()).toEqual({ error: 'ADMIN_PASSWORD_REQUIRED' });
        const grant = (input: Record<string, unknown>) => post('/api/ipc/setOrgAdmin', [input], admin.token);
        expect((await grant({ userId: userId('desk'), orgAdmin: true })).json()).toEqual({ error: 'ADMIN_PASSWORD_REQUIRED' });
        expect(service.getUserByUsername('second')).toBeFalsy();
        expect(orgAdmin()).toBe(0);

        expect((await save({ ...second, adminPassword: PASSWORD })).statusCode).toBe(200);
        expect((service.getUserByUsername('second') as any).org_admin).toBe(1);
        expect((await grant({ userId: userId('desk'), orgAdmin: true, adminPassword: PASSWORD })).statusCode).toBe(200);
        expect(orgAdmin()).toBe(1);
        // Editing someone who is an admin already, or removing the access, asks nothing.
        expect((await save({ ...desk, name: 'Desk Admin' })).statusCode).toBe(200);
        expect((await grant({ userId: userId('desk'), orgAdmin: false })).statusCode).toBe(200);
        expect((await save({ username: 'nurse', password: 'nurse-pass', role: 'nurse', name: 'Nurse' })).statusCode).toBe(200);
    });

    it('asks for the password before a deactivated admin is let back in', async () => {
        const admin = await signIn();
        const id = userId('desk');
        const call = (method: string, args: unknown[]) => post(`/api/ipc/${method}`, args, admin.token);
        await call('setOrgAdmin', [{ userId: id, orgAdmin: true, adminPassword: PASSWORD }]);
        expect((await call('deleteUser', [id])).statusCode).toBe(200);

        // Deactivating keeps the admin flag, whatever role the request names.
        const back = { id, role: 'receptionist', name: 'Front Desk', active: 1 };
        expect((await call('saveUser', [back])).json()).toEqual({ error: 'ADMIN_PASSWORD_REQUIRED' });
        expect((await call('saveUser', [{ ...back, active: undefined }])).json()).toEqual({ error: 'ADMIN_PASSWORD_REQUIRED' });
        expect((await signIn('desk', 'desk-pass')).status).toBe(401);
        expect((await call('saveUser', [{ ...back, active: 0 }])).statusCode).toBe(200);
        expect((await call('saveUser', [{ ...back, adminPassword: PASSWORD }])).statusCode).toBe(200);
        expect((await signIn('desk', 'desk-pass')).status).toBe(200);
    });

    it('never lets an admin lock themselves out, whoever the request says is acting', async () => {
        const admin = await signIn();
        await post('/api/ipc/saveUser', [{ username: 'second', password: 'second-admin-password', role: 'admin', name: 'Second Admin', adminPassword: PASSWORD }], admin.token);
        const second = await signIn('second', 'second-admin-password');
        const id = userId('second');
        const call = (method: string, args: unknown[]) => post(`/api/ipc/${method}`, args, second.token);
        const own = { error: 'You cannot deactivate your own account.' };

        const button = await call('deleteUser', [id, userId('admin')]);
        expect(button.statusCode).toBe(400);
        expect(button.json()).toEqual(own);
        const edit = await call('saveUser', [{ id, role: 'admin', name: 'Second Admin', active: 0 }, userId('admin')]);
        expect(edit.json()).toEqual(own);
        expect((await call('purgeUser', [id])).json()).toEqual({ error: 'You cannot purge your own account.' });
        expect(await stillSignedIn(second.token)).toBe(true);
    });

    it('counts wrong passwords for new admins with the others', async () => {
        const admin = await signIn();
        const second = { username: 'second', password: 'second-admin-password', role: 'admin', name: 'Second Admin' };
        const answers = await Promise.all(Array.from({ length: 20 }, () =>
            post('/api/ipc/saveUser', [{ ...second, adminPassword: 'wrong' }], admin.token)));
        expect(answers.filter((res) => res.statusCode === 400)).toHaveLength(5);
        expect(answers.filter((res) => res.statusCode === 429)).toHaveLength(15);
        expect((await post('/api/auth/password', { currentPassword: PASSWORD, newPassword: NEXT }, admin.token)).statusCode).toBe(429);
    });

    it('asks an admin for a longer temporary password too', async () => {
        await service.saveUser({ username: 'second', password: 'second-admin-password', role: 'admin', name: 'Second Admin' });
        const admin = await signIn();
        const url = `/api/admin/users/${userId('second')}/password`;

        const short = await post(url, { adminPassword: PASSWORD, temporaryPassword: 'abcdef' }, admin.token);
        expect(short.statusCode).toBe(400);
        expect(short.json()).toEqual({ error: 'PASSWORD_TOO_SHORT' });
        expect((await signIn('second', 'second-admin-password')).status).toBe(200);

        expect((await post(url, { adminPassword: PASSWORD, temporaryPassword: 'temporary-password' }, admin.token)).statusCode).toBe(200);
    });

    it('lets an admin give someone a temporary password that they must change', async () => {
        const admin = await signIn();
        const desk = await signIn('desk', 'desk-pass');
        // An account an admin made starts on a temporary password.
        expect(desk.user.password_reset_required).toBe(1);
        expect(admin.user.password_reset_required).toBe(0);

        const res = await post(`/api/admin/users/${userId('desk')}/password`,
            { adminPassword: PASSWORD, temporaryPassword: 'temp-pass' }, admin.token);
        expect(res.json()).toEqual({ success: true });
        expect(await stillSignedIn(desk.token)).toBe(false);
        const again = await signIn('desk', 'temp-pass');
        expect(again.user.password_reset_required).toBe(1);
        expect(actions()).toContain('USER_PASSWORD_RESET');

        await post('/api/auth/password', { currentPassword: 'temp-pass', newPassword: 'desk-pass-2' }, again.token);
        expect((await signIn('desk', 'desk-pass-2')).user.password_reset_required).toBe(0);
    });

    it('keeps resets and the recovery code to admins who give their password', async () => {
        const desk = await signIn('desk', 'desk-pass');
        for (const [url, body] of [
            [`/api/admin/users/${userId('admin')}/password`, { adminPassword: 'desk-pass', temporaryPassword: 'taken-over' }],
            ['/api/admin/recovery-code', { password: 'desk-pass' }],
            ['/api/admin/recovery-code/confirm', { recoveryCode: 'CODE-1' }]
        ] as const) {
            expect((await post(url, body, desk.token)).statusCode, url).toBe(403);
        }
        const admin = await signIn();
        expect((await post('/api/admin/recovery-code', { password: 'wrong' }, admin.token)).json()).toEqual({ error: 'INVALID_CREDENTIALS' });
        expect((await post('/api/admin/recovery-code', { password: PASSWORD })).statusCode).toBe(401);
        expect(recovery.made).toBe(0);
    });

    it('makes a new recovery code that takes over once confirmed', async () => {
        const admin = await signIn();
        expect((await post('/api/admin/recovery-code', { password: PASSWORD }, admin.token)).json()).toEqual({ recoveryCode: 'CODE-1' });
        expect((await post('/api/admin/recovery-code/confirm', { recoveryCode: 'CODE-9' }, admin.token)).json())
            .toEqual({ error: 'INVALID_RECOVERY_ACK' });
        expect((await post('/api/admin/recovery-code/confirm', { recoveryCode: ' code-1 ' }, admin.token)).statusCode).toBe(200);
        expect(recovery.confirmed).toEqual(['CODE-1']);
        expect(actions()).toEqual(expect.arrayContaining(['RECOVERY_CODE_NEW', 'RECOVERY_CODE_CONFIRMED']));
    });

    it('serves none of this unless the host turns it on, and no recovery code without a place to keep it', async () => {
        const admin = await signIn();
        await server.close();
        server = serve({});
        expect((await post('/api/admin/recovery-code', { password: PASSWORD }, admin.token)).statusCode).toBe(404);
        expect((await post('/api/auth/password', { currentPassword: 'wrong', newPassword: NEXT }, admin.token)).statusCode).toBe(400);
        await server.close();
        server = serve(undefined);
        expect((await signIn('desk', 'desk-pass')).user).not.toHaveProperty('password_reset_required');
        expect((await post('/api/auth/password', { currentPassword: PASSWORD, newPassword: NEXT }, admin.token)).statusCode).toBe(404);
    });
});
