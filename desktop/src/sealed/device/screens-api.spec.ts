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
import { KeptSession, screensApi, SessionKeep } from './screens-api';
import { SealedDevice } from './sealed-device';
import { signUp } from './sign-up';
import { StaffSession } from './staff';

let root: string;
let app: ReturnType<typeof createJournalServer>;
let device: SealedDevice;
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
    handle = screensApi(new StaffSession(device, (hash, password) => argon2.verify(hash, password)));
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
        expect(await doctor.invoke<any>('abdmGetConfig', [])).toMatchObject({ paired: false, unavailable: expect.stringContaining('Choose a clinic computer') });
    });

    it('refuses what needs a server itself, whatever the screens ask', async () => {
        await doctor.login('doctor', admin.password);
        for (const method of ['cloudBackupStatus', 'cloudBackupEnable', 'backupRunNow', 'backupList', 'serverVersionStatus']) {
            await expect(doctor.invoke(method, [{}])).rejects.toThrow('Forbidden');
        }
        await expect(doctor.invoke('abdmHiuGetPublicKey', [{}])).rejects.toThrow('Not available with sealed records yet');
        await expect(doctor.call('GET', '/api/admin/devices')).rejects.toThrow('Not available with sealed records yet');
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
        for (let i = 0; i < 8; i++) last = await guesser.login('second', `guess ${i}`);
        expect(last.error).toBe('TOO_MANY_ATTEMPTS');
        const bare = await handle({ method: 'POST', path: '/api/ipc/getPatients', headers: {}, body: '[""]' });
        expect(bare.status).toBe(401);
    });
});

describe('a reload of the page', () => {
    let kept: KeptSession | null = null;
    let clock = 0;
    const keep: SessionKeep = { load: async () => kept, save: async (session) => { kept = session; } };
    /** A new worker: nothing in memory, only what the device kept and the tab's token. */
    const reload = () => {
        handle = screensApi(new StaffSession(device, (hash, password) => argon2.verify(hash, password)), () => clock, keep);
    };

    it('stays signed in, with the same tab only', async () => {
        reload();
        const tab = client();
        expect(await tab.login('doctor', admin.password)).toMatchObject({ ok: true });
        expect(kept).not.toBeNull();
        reload();
        expect(await tab.invoke<any[]>('getPatients', [''])).toHaveLength(1);
        reload();
        await expect(client().invoke('getPatients', [''])).rejects.toThrow();
        const forged = await handle({ method: 'POST', path: '/api/ipc/getPatients', headers: { authorization: 'Bearer 00' }, body: '[""]' });
        expect(forged.status).toBe(401);
    });

    it('does not answer one person\'s token once another has signed in', async () => {
        const staff = new StaffSession(device, (hash, password) => argon2.verify(hash, password));
        handle = screensApi(staff, () => clock, keep);
        const tab = client();
        await tab.login('doctor', admin.password);
        staff.signOut();
        await staff.signIn('desk', 'temporary-2', undefined, true);
        await expect(tab.invoke('getPatients', [''])).rejects.toThrow();
    });

    it('asks for the password again once signed out, expired or changed', async () => {
        reload();
        const tab = client();
        await tab.login('doctor', admin.password);
        await tab.logout();
        expect(kept).toBeNull();

        await tab.login('doctor', admin.password);
        clock += 8 * 60 * 60 * 1000 + 1;
        reload();
        await expect(tab.invoke('getPatients', [''])).rejects.toThrow();

        await tab.login('doctor', admin.password);
        const desk = client();
        await desk.login('desk', 'temporary-2');
        const before = { ...kept! };
        await desk.call('POST', '/api/auth/password', { currentPassword: 'temporary-2', newPassword: 'chosen words' });
        reload();
        expect(await desk.invoke<any>('getPublicSettings', [])).toBeDefined();
        kept = before;
        reload();
        await expect(desk.invoke('getPublicSettings', [])).rejects.toThrow();
    });
});

describe('the clinic details a receipt is headed with', () => {
    it('are the ones saved in Settings', async () => {
        handle = screensApi(new StaffSession(device, (hash, password) => argon2.verify(hash, password)));
        const tab = client();
        await tab.login('doctor', admin.password);
        await tab.invoke('saveSettings', [{ clinic_name: 'Made-up Clinic' }]);
        expect(await tab.invoke<any>('getPublicSettings', [])).toMatchObject({ clinic_name: 'Made-up Clinic' });
    });
});
