import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as argon2 from 'argon2';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createJournalServer } from '../../server/sealed-journal/http';
import { Journal } from '../../server/sealed-journal/journal';
import { JournalStore } from '../../server/sealed-journal/store';
import { decodeTicket } from '../../shared/sealed/ticket';
import { loadSqlite } from '../engine/load-sqlite';
import { newDeviceKeys } from './device-keys';
import { JournalClient } from './journal-client';
import { openExport } from './export-file';
import { MemoryStore } from './local-store';
import { SealedDevice } from './sealed-device';
import { signUp } from './sign-up';
import { StaffSession } from './staff';

let root: string;
let app: ReturnType<typeof createJournalServer>;
let device: SealedDevice;
let session: StaffSession;
let online = true;

const fetchOrFail: typeof fetch = (input, init) => online ? fetch(input, init) : Promise.reject(new TypeError('offline'));
const admin = { name: 'Dr. Test', username: 'doctor', password: 'a long test password' };

beforeAll(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sqlite3 = await loadSqlite();
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'sealed-staff-'));
    const store = new JournalStore(root);
    app = createJournalServer(new Journal(store, 300));
    const origin = await app.listen({ port: 0, host: '127.0.0.1' });
    const keys = await newDeviceKeys();
    const { ticket } = await signUp({
        sqlite3, origin, invite: await store.createInvite(), device: { id: 'desk', ...keys }, admin
    });
    const { clinic, keys: clinicKeys, devices, seen } = decodeTicket(ticket);
    device = new SealedDevice({
        sqlite3, clinic, keys: clinicKeys, devices, seen, device: 'desk', signingKey: keys.signingKey, boxKey: keys.boxKey,
        journal: new JournalClient({ origin, clinic, device: 'desk', signingKey: keys.signingKey, fetch: fetchOrFail }),
        store: new MemoryStore()
    });
    await device.open();
    session = new StaffSession(device, (hash, password) => argon2.verify(hash, password));
});

afterAll(async () => {
    device.close();
    await app.close();
    await fs.rm(root, { recursive: true, force: true });
});

const patient = { name: 'Zubeida Testcase', age: 30, gender: 'Female', mobile: '9111100000' };

describe('staff on a sealed device', () => {
    it('does nothing before someone signs in, or for a wrong password', async () => {
        await expect(session.call('getPatients', [''])).rejects.toThrow('Sign in first');
        await expect(session.signIn('doctor', 'not the password')).rejects.toThrow('Wrong username or password');
        await expect(session.signIn('nobody', admin.password)).rejects.toThrow('Wrong username or password');
        await expect(session.requireAdmin()).rejects.toThrow('Sign in first');
    });

    it('lets the first administrator sign in and add staff, who choose their own password', async () => {
        const result = await session.signIn('doctor', admin.password);
        expect(result).toMatchObject({ staff: { name: 'Dr. Test', role: 'admin' } });
        const desk = { name: 'Front Desk', username: 'desk', password: 'temporary-1', role: 'receptionist' };
        await expect(session.call('saveUser', [{ ...desk, password: 'short' }])).rejects.toThrow('at least 6');
        await expect(session.call('saveUser', [{ ...desk, role: 'admin' }])).rejects.toThrow('at least 12');
        await session.call('saveUser', [desk]);
        const audit = await session.call('getAuditLogs', []) as Array<{ action: string; user_id: number }>;
        expect(audit.find((row) => row.action === 'USER_CREATE')?.user_id).toBe(1);

        expect(await session.signIn('desk', 'temporary-1')).toEqual({ mustChangePassword: true });
        await expect(session.call('getPatients', [''])).rejects.toThrow('Sign in first');
        await expect(session.signIn('desk', 'temporary-1', 'temporary-1')).rejects.toThrow('different');
        expect(await session.signIn('desk', 'temporary-1', 'my own words')).toMatchObject({ staff: { role: 'receptionist' } });
        expect(await session.signIn('desk', 'my own words')).toMatchObject({ staff: { role: 'receptionist' } });
    });

    it('takes a username with other capitals or spaces around it, unless two accounts are that alike', async () => {
        expect(await session.signIn(' Doctor ', admin.password)).toMatchObject({ staff: { name: 'Dr. Test', role: 'admin' } });
        await expect(session.signIn('Doctor', 'not the password')).rejects.toThrow('Wrong username or password');
        await session.signIn('doctor', admin.password);
        await session.call('saveUser', [{ name: 'One Test', username: 'alike', password: 'temporary-1', role: 'receptionist' }]);
        await session.call('saveUser', [{ name: 'Two Test', username: 'Alike', password: 'temporary-2', role: 'receptionist' }]);
        expect(await session.signIn('Alike', 'temporary-2')).toEqual({ mustChangePassword: true });
        await expect(session.signIn('ALIKE', 'temporary-2')).rejects.toThrow('Wrong username or password');
    });

    it('holds each person to what their role allows, as the server does', async () => {
        await session.signIn('desk', 'my own words');
        await session.call('savePatient', [patient]);
        expect(await session.call('getPatients', ['9111100000'])).toHaveLength(1);
        for (const method of ['getUsers', 'saveUser', 'getAuditLogs', 'completeConsultation', 'getRoles']) {
            await expect(session.call(method, [{}])).rejects.toThrow('does not allow');
        }
        await expect(session.requireAdmin()).rejects.toThrow('administrator');
    });

    it('lets only an administrator reset a forgotten password, to a temporary one', async () => {
        await session.signIn('desk', 'my own words');
        await expect(session.resetPassword('desk', 'temporary-2')).rejects.toThrow('administrator');
        await session.signIn('doctor', admin.password);
        await expect(session.resetPassword('nobody', 'temporary-2')).rejects.toThrow('no account');
        await expect(session.resetPassword('doctor', 'temporary-2-long')).rejects.toThrow('your own');
        await expect(session.resetPassword('desk', 'short')).rejects.toThrow('at least 6');
        await session.resetPassword('desk', 'temporary-2');
        await expect(session.signIn('desk', 'my own words')).rejects.toThrow('Wrong username or password');
        expect(await session.signIn('desk', 'temporary-2')).toEqual({ mustChangePassword: true });
        await session.signIn('desk', 'temporary-2', 'my own words');
    });

    it('replaces an administrator\'s password only for an administrator\'s account', async () => {
        await expect(session.replaceAdminPassword('desk', 'a brand new long one')).rejects.toThrow('not an administrator');
        await expect(session.replaceAdminPassword('doctor', 'too short')).rejects.toThrow('at least 12');
        await session.replaceAdminPassword('doctor', 'a brand new long one');
        // It leaves nobody signed in.
        await expect(session.call('getPatients', [''])).rejects.toThrow('Sign in first');
        expect(await session.signIn('doctor', 'a brand new long one')).toHaveProperty('staff');
        await session.replaceAdminPassword('doctor', admin.password);
    });

    it('lets only an administrator take a copy of the records or the access log', async () => {
        await session.signIn('desk', 'my own words');
        await expect(session.exportRecords('a long export password')).rejects.toThrow('administrator');
        await expect(session.accessLog()).rejects.toThrow('administrator');
        await session.signIn('doctor', admin.password);
        await expect(session.exportRecords('short')).rejects.toThrow('at least 12');
        const file = await session.exportRecords('a long export password');
        expect((await openExport('a long export password', file)).length).toBeGreaterThan(0);
        // A name that a spreadsheet would run as a formula.
        await session.call('saveUser', [{ name: '=1+1', username: 'sum', password: 'temporary-9', role: 'receptionist' }]);
        await session.signIn('sum', 'temporary-9', 'chosen words');
        await session.signIn('doctor', admin.password);
        const csv = await session.accessLog();
        expect(csv.split('\r\n')[0]).toBe('"timestamp","actor_name","action","table_name","record_id","details","device_id"');
        expect(csv).toContain('"RECORDS_EXPORTED"');
        expect(csv).toContain('"ACCESS_LOG_EXPORTED"');
        expect(csv).toContain('"\'=1+1"');
        expect(csv).not.toContain(',"=1+1"');
    }, 30_000);

    it('stops a deactivated account at its next step', async () => {
        await session.signIn('desk', 'my own words');
        const id = await device.run((records) => (records.getUserByUsername('desk') as any).id);
        await device.run((records) => records.deleteUser(id));
        await expect(session.call('getPatients', [''])).rejects.toThrow('Sign in first');
        await expect(session.signIn('desk', 'my own words')).rejects.toThrow('Wrong username or password');
    });

    it('lets only an administrator name the devices, and keeps the names in the records', async () => {
        await session.signIn('doctor', admin.password);
        const tablet = await device.addDevice('tablet', (await newDeviceKeys()).publicKeys);
        expect(tablet).toBeDefined();
        expect(await session.deviceNames()).toEqual({});

        await session.nameDevice('desk', '  Front desk  ');
        await expect(session.nameDevice('tablet', 'front DESK')).rejects.toThrow('already has that name');
        await expect(session.nameDevice('tablet', '   ')).rejects.toThrow('Give the device a name');
        await expect(session.nameDevice('stranger', 'Spare')).rejects.toThrow('not one of the organisation');
        await session.nameDevice('tablet', 'Ward tablet');
        expect(await session.deviceNames()).toEqual({ desk: 'Front desk', tablet: 'Ward tablet' });

        // A removed device's name is free for the one that takes its place.
        await device.removeDevice('tablet');
        await session.nameDevice('desk', 'Ward tablet');
        const audit = await session.call('getAuditLogs', []) as Array<{ action: string }>;
        expect(audit.some((row) => row.action === 'DEVICE_NAMED')).toBe(true);

        await session.signIn('desk', 'my own words').catch(() => undefined);
    });

    it('signs in without the service, to read', async () => {
        online = false;
        try {
            expect(await session.signIn('doctor', admin.password)).toHaveProperty('staff');
            expect(await session.call('getPatients', ['9111100000'])).toHaveLength(1);
        } finally {
            online = true;
        }
    }, 30_000);
});
