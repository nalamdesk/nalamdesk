import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as argon2 from 'argon2';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createJournalServer } from '../../server/sealed-journal/http';
import { Journal } from '../../server/sealed-journal/journal';
import { JournalStore } from '../../server/sealed-journal/store';
import { ServerClient, SessionTokens } from '../../shared/server-client';
import { decodeTicket } from '../../shared/sealed/ticket';
import { loadSqlite } from '../engine/load-sqlite';
import { newDeviceKeys } from './device-keys';
import { JournalClient } from './journal-client';
import { MemoryStore } from './local-store';
import { screensApi } from './screens-api';
import { SealedDevice } from './sealed-device';
import { signUp } from './sign-up';
import { StaffSession } from './staff';

let root: string;
let app: ReturnType<typeof createJournalServer>;
let device: SealedDevice;
let session: StaffSession;
let handle: ReturnType<typeof screensApi>;

const admin = { name: 'Dr. Test', username: 'doctor', password: 'a long test password' };

/** The client the screens themselves use, talking to the device. */
function client() {
    let tokens: SessionTokens | null = null;
    return new ServerClient({
        transport: { request: (request) => handle(request), stream: async () => ({ status: 200 }) },
        tokens: { get: () => tokens, set: (next) => { tokens = next; } }
    });
}

beforeAll(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const sqlite3 = await loadSqlite();
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'sealed-screens-api-'));
    const store = new JournalStore(root);
    app = createJournalServer(new Journal(store, 300));
    const origin = await app.listen({ port: 0, host: '127.0.0.1' });
    const keys = await newDeviceKeys();
    const { ticket } = await signUp({ sqlite3, origin, invite: await store.createInvite(), device: { id: 'desk', ...keys }, admin });
    const { clinic, keys: clinicKeys, devices, seen } = decodeTicket(ticket);
    device = new SealedDevice({
        sqlite3, clinic, keys: clinicKeys, devices, seen, device: 'desk', signingKey: keys.signingKey, boxKey: keys.boxKey,
        journal: new JournalClient({ origin, clinic, device: 'desk', signingKey: keys.signingKey }),
        store: new MemoryStore()
    });
    await device.open();
    session = new StaffSession(device, (hash, password) => argon2.verify(hash, password));
    handle = screensApi(session);
});

afterAll(async () => {
    device.close();
    await app.close();
    await fs.rm(root, { recursive: true, force: true });
});

describe('what the screens ask, answered on the device', () => {
    const doctor = client();

    it('greets, signs in, and runs a method', async () => {
        await expect(doctor.hello()).resolves.toMatchObject({ product: 'NalamDesk' });
        expect(await doctor.login('doctor', 'wrong password')).toEqual({ ok: false, error: 'Invalid credentials' });
        const login = await doctor.login('doctor', admin.password);
        expect(login).toMatchObject({ ok: true, user: { username: 'doctor', role: 'admin', password_reset_required: 0 } });
        await doctor.invoke('savePatient', [{ name: 'Zubeida Testcase', age: 30, gender: 'Female', mobile: '9111100000' }]);
        expect(await doctor.invoke<any[]>('getPatients', [''])).toHaveLength(1);
        // ABDM settings are read here; how the connection stands needs the clinic computer.
        expect(await doctor.invoke<any>('abdmGetConfig', [])).toMatchObject({ paired: false, unavailable: expect.stringContaining('not running on this device') });
    });

    it('refuses what needs a server itself, whatever the screens ask', async () => {
        await doctor.login('doctor', admin.password);
        for (const method of ['cloudBackupStatus', 'cloudBackupEnable', 'backupRunNow', 'backupList', 'serverVersionStatus']) {
            await expect(doctor.invoke(method, [{}])).rejects.toThrow('Forbidden');
        }
        await expect(doctor.invoke('abdmHiuGetPublicKey', [{}])).rejects.toThrow('Not available for hosted organisations yet');
        await expect(doctor.call('GET', '/api/admin/devices')).rejects.toThrow('Not available for hosted organisations yet');
    });

    it('asks for the administrator password before making another administrator', async () => {
        const second = { name: 'Second', username: 'second', password: 'another long password', role: 'admin' };
        await expect(doctor.invoke('saveUser', [second])).rejects.toThrow('ADMIN_PASSWORD_REQUIRED');
        await expect(doctor.invoke('saveUser', [{ ...second, adminPassword: 'not it' }])).rejects.toThrow('INVALID_CREDENTIALS');
        await doctor.invoke('saveUser', [{ ...second, adminPassword: admin.password }]);
        expect((await doctor.invoke<any[]>('getUsers', [])).map((user) => user.username)).toContain('second');
    });

    it('asks again before a deactivated administrator is made active', async () => {
        const second = (await doctor.invoke<any[]>('getUsers', [])).find((user) => user.username === 'second');
        const change = { id: second.id, username: 'second', name: 'Second', role: 'admin' };
        await doctor.invoke('saveUser', [{ ...change, active: 0 }]);
        await expect(doctor.invoke('saveUser', [{ ...change, role: 'doctor', active: 1 }])).rejects.toThrow('ADMIN_PASSWORD_REQUIRED');
        await doctor.invoke('saveUser', [{ ...change, active: 1, adminPassword: admin.password }]);
    });

    it('keeps the root user, the first account, out of reach of other administrators', async () => {
        const users = await doctor.invoke<any[]>('getUsers', []);
        expect(users.filter((user) => user.is_root).map((user) => user.username)).toEqual(['doctor']);
        const root = users.find((user) => user.is_root);
        const second = client();
        expect(await second.login('second', 'another long password')).toMatchObject({ user: { role: 'admin', is_root: false } });
        const confirm = { adminPassword: 'another long password' };
        for (const [method, input] of [
            ['saveUser', { id: root.id, username: 'doctor', name: 'Taken', role: 'receptionist', ...confirm }],
            ['deleteUser', root.id], ['purgeUser', { id: root.id, ...confirm }],
            ['setOrgAdmin', { userId: root.id, orgAdmin: false, ...confirm }],
            ['saveUserOverride', { userId: root.id, capability: 'getPatients', effect: 'deny' }]
        ] as const) {
            await expect(second.invoke(method, [input]), method).rejects.toThrow('Only the root user');
        }
        await expect(second.call('POST', `/api/admin/users/${root.id}/password`, { adminPassword: 'another long password', temporaryPassword: 'a temporary password' }))
            .rejects.toThrow('Only the root user');
        // With new recovery codes, another administrator could set the root user's password.
        await expect(session.assertMayReplaceRecovery('another long password')).rejects.toThrow('Only the root user');
        expect(await session.isRoot()).toBe(false);
        expect(await doctor.login('doctor', admin.password)).toMatchObject({ user: { is_root: true } });
        const own = { id: root.id, username: 'doctor', name: 'Dr. Test', role: 'admin', adminPassword: admin.password };
        await doctor.invoke('saveUser', [own]);
        // Nor can it step down, which would hand the place to the next administrator.
        await expect(doctor.invoke('saveUser', [{ ...own, role: 'doctor' }])).rejects.toThrow('your own');
        await expect(doctor.invoke('saveUser', [{ ...own, active: 0 }])).rejects.toThrow('your own');
        await expect(doctor.invoke('deleteUser', [root.id])).rejects.toThrow('your own');
        await expect(doctor.invoke('setOrgAdmin', [{ userId: root.id, orgAdmin: false }])).rejects.toThrow('your own');
        expect((await doctor.invoke<any[]>('getUsers', [])).find((user) => user.is_root).username).toBe('doctor');
        await expect(session.assertMayReplaceRecovery('not it')).rejects.toThrow('not your password');
        await session.assertMayReplaceRecovery(admin.password);
        const nobody = new StaffSession(device, (hash, password) => argon2.verify(hash, password));
        await expect(nobody.assertMayReplaceRecovery(admin.password)).rejects.toThrow('Sign in first');
    });

    it('keeps a role to its own methods, and sends a temporary password to be changed', async () => {
        await doctor.invoke('saveUser', [{ name: 'Desk', username: 'desk', password: 'temporary-1', role: 'receptionist' }]);
        const desk = client();
        expect(await desk.login('desk', 'temporary-1')).toMatchObject({ ok: true, user: { role: 'receptionist', password_reset_required: 1 } });
        await expect(desk.invoke('getUsers', [])).rejects.toThrow('Forbidden');
        expect(await device.run((records) => records.getAuditLogs(-1).map((entry: any) => entry.action))).toContain('AUTH_DENIED');
        // One person at a time on a device: the doctor's session ended.
        await expect(doctor.invoke('getPatients', [''])).rejects.toThrow();
        await expect(desk.call('POST', '/api/auth/password', { currentPassword: 'no', newPassword: 'my own words' })).rejects.toThrow('INVALID_CREDENTIALS');
        await desk.call('POST', '/api/auth/password', { currentPassword: 'temporary-1', newPassword: 'my own words' });
        await desk.logout();
        await expect(desk.invoke('getPatients', [''])).rejects.toThrow();
        expect(await desk.login('desk', 'my own words')).toMatchObject({ ok: true, user: { password_reset_required: 0 } });
    });

    it('lets an administrator reset a password by account, with their own', async () => {
        await doctor.login('doctor', admin.password);
        const id = (await doctor.invoke<any[]>('getUsers', [])).find((user) => user.username === 'desk').id;
        const url = `/api/admin/users/${id}/password`;
        await expect(doctor.call('POST', url, { adminPassword: 'no', temporaryPassword: 'temporary-2' })).rejects.toThrow('INVALID_CREDENTIALS');
        await doctor.call('POST', url, { adminPassword: admin.password, temporaryPassword: 'temporary-2' });
        expect(await client().login('desk', 'temporary-2')).toMatchObject({ ok: true, user: { password_reset_required: 1 } });
    });

    it('slows down guessing, and answers nothing without a session', async () => {
        const guesser = client();
        let last: any;
        for (let i = 0; i < 8; i++) last = await guesser.login(i % 2 ? 'second' : ' Second', `guess ${i}`);
        expect(last.error).toBe('TOO_MANY_ATTEMPTS');
        const bare = await handle({ method: 'POST', path: '/api/ipc/getPatients', headers: {}, body: '[""]' });
        expect(bare.status).toBe(401);
    });
});

describe('reloading the page', () => {
    const verify = (hash: string, password: string) => argon2.verify(hash, password);
    /** A page: its own records worker, so only what is kept and the tokens carry over. */
    function reloadable() {
        let kept: any = null;
        const keeper = { load: async () => kept, save: async (next: any) => { kept = next; } };
        let tokens: SessionTokens | null = null;
        let page = screensApi(new StaffSession(device, verify), Date.now, keeper);
        const browser = new ServerClient({
            transport: { request: (request) => page(request), stream: async () => ({ status: 200 }) },
            tokens: { get: () => tokens, set: (next) => { tokens = next; } }
        });
        const reload = () => { page = screensApi(new StaffSession(device, verify), Date.now, keeper); };
        return { browser, reload, kept: () => kept, tokens: () => tokens };
    }

    it('keeps the same person signed in, and keeps no token that would open anything', async () => {
        const { browser, reload, kept, tokens } = reloadable();
        await browser.login('doctor', admin.password);
        reload();
        expect(await browser.invoke<any[]>('getPatients', [''])).toBeInstanceOf(Array);
        expect(JSON.stringify(kept())).not.toContain(tokens()!.refreshToken);
        expect(JSON.stringify(kept())).not.toContain(admin.password);
    });

    it('asks to sign in again after signing out, or with someone else\u2019s token', async () => {
        const { browser, reload, kept, tokens } = reloadable();
        await browser.login('doctor', admin.password);
        const stolen = tokens()!;
        await browser.logout();
        expect(kept()).toBeNull();
        reload();
        await expect(browser.invoke('getPatients', [''])).rejects.toThrow();

        await browser.login('doctor', admin.password);
        reload();
        const other = screensApi(new StaffSession(device, verify), Date.now, { load: async () => kept(), save: async () => undefined });
        const answered = await other({ method: 'POST', path: '/api/auth/refresh', headers: {}, body: JSON.stringify({ refreshToken: stolen.refreshToken }) });
        expect(answered.status).toBe(401);
    });
});

describe('a kept sign-in and passwords', () => {
    it('gets new tokens with a new password, and leaves the old refresh token worthless', async () => {
        let kept: any = null;
        const keeper = { load: async () => kept, save: async (next: any) => { kept = next; } };
        const verify = (hash: string, password: string) => argon2.verify(hash, password);
        let tokens: SessionTokens | null = null;
        let page = screensApi(new StaffSession(device, verify), Date.now, keeper);
        const browser = new ServerClient({
            transport: { request: (request) => page(request), stream: async () => ({ status: 200 }) },
            tokens: { get: () => tokens, set: (next) => { tokens = next; } }
        });
        const person = { name: 'Nila', username: 'nila', password: 'the first password here', role: 'receptionist' };
        await browser.login('doctor', admin.password);
        await browser.invoke('saveUser', [person]);
        await browser.login('nila', person.password);
        const before = tokens!.refreshToken;
        await browser.call('POST', '/api/auth/password', { currentPassword: person.password, newPassword: 'the second password here' });
        expect(tokens!.refreshToken).not.toBe(before);

        page = screensApi(new StaffSession(device, verify), Date.now, keeper);
        const refresh = (refreshToken?: string) => page({ method: 'POST', path: '/api/auth/refresh', headers: {}, body: JSON.stringify({ refreshToken }) });
        expect((await refresh(before)).status).toBe(401);
        expect((await refresh(tokens!.refreshToken)).status).toBe(200);
    });
});
