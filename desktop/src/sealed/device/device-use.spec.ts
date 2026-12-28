import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
import { lastUsed, noteUse, UNUSED_DAYS, unusedDevices } from './device-use';
import { JournalClient } from './journal-client';
import { MemoryStore } from './local-store';
import { SealedDevice, type SealedDeviceOptions } from './sealed-device';
import { signUp } from './sign-up';
import { StaffSession } from './staff';

const DAY_MS = 24 * 60 * 60 * 1000;
const admin = { name: 'Dr. Test', username: 'doctor', password: 'a long test password' };

let root: string;
let app: ReturnType<typeof createJournalServer>;
let origin: string;
let device: SealedDevice;
let staff: StaffSession;
let sqlite3: any;

type Joined = Pick<SealedDeviceOptions, 'clinic' | 'keys' | 'devices' | 'former' | 'seen'>;
async function open(id: string, keys: Awaited<ReturnType<typeof newDeviceKeys>>, joined: Joined) {
    const one = new SealedDevice({
        sqlite3, ...joined, device: id, signingKey: keys.signingKey, boxKey: keys.boxKey, store: new MemoryStore(),
        journal: new JournalClient({ origin, clinic: joined.clinic, device: id, signingKey: keys.signingKey })
    });
    await one.open();
    return one;
}

const laterBy = (days: number) => vi.setSystemTime(Date.now() + days * DAY_MS);
const current = () => Object.keys(device.devices.current).filter((id) => id.startsWith('phone') || id === 'desk').sort();

beforeEach(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.useFakeTimers({ now: new Date('2026-12-28T10:00:00'), toFake: ['Date'] });
    sqlite3 = await loadSqlite();
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'sealed-use-'));
    const store = new JournalStore(root);
    app = createJournalServer(new Journal(store, 300));
    origin = await app.listen({ port: 0, host: '127.0.0.1' });
    const keys = await newDeviceKeys();
    const { ticket } = await signUp({ sqlite3, origin, invite: await store.createInvite(), device: { id: 'desk', ...keys }, admin });
    device = await open('desk', keys, decodeTicket(ticket));
    staff = new StaffSession(device, (hash, password) => argon2.verify(hash, password));
    await staff.signIn('doctor', admin.password);
});

afterEach(async () => {
    vi.useRealTimers();
    device.close();
    await app.close();
    await fs.rm(root, { recursive: true, force: true });
});

describe('devices nobody opens', () => {
    it('are noted once a day', async () => {
        await noteUse(device);
        const { n } = device.at;
        await noteUse(device);
        expect(device.at.n).toBe(n);
        laterBy(1);
        await noteUse(device);
        expect(device.at.n).toBe(n + 1);
        expect(await lastUsed(device)).toEqual({ desk: '2026-12-29' });
    });

    it('are still found long after the last day they were used is itself forgotten', async () => {
        await device.addDevice('phone-lost', (await newDeviceKeys()).publicKeys);
        for (let day = 0; day < 2 * UNUSED_DAYS + 5; day++) {
            await noteUse(device);
            expect(await unusedDevices(device)).toEqual(day < UNUSED_DAYS ? [] : ['phone-lost']);
            laterBy(1);
        }
    });

    it('are removed after 30 days on which the others worked, and one that is used is not', async () => {
        const lost = await newDeviceKeys();
        const used = await newDeviceKeys();
        await device.addDevice('phone-lost', lost.publicKeys);
        const join = await device.addDevice('phone-used', used.publicKeys);
        const phone = await open('phone-used', used, { clinic: decodeTicketClinic(), ...join });
        await noteUse(device);
        // Closed for two months: nobody is forgotten for that.
        laterBy(60);
        for (let day = 1; day < UNUSED_DAYS - 1; day++) {
            await noteUse(device);
            laterBy(1);
        }
        await phone.reach(device.at.n);
        await noteUse(phone);
        await device.reach(phone.at.n);
        await staff.removeUnused();
        expect(current()).toEqual(['desk', 'phone-lost', 'phone-used']);

        laterBy(1);
        await noteUse(device);
        staff.signOut();
        await staff.removeUnused();
        expect(current()).toContain('phone-lost');
        let removing: Promise<void> | undefined;
        staff.onSignedIn = () => { removing = staff.removeUnused(); };
        await staff.signIn('doctor', admin.password);
        await removing;
        expect(current()).toEqual(['desk', 'phone-used']);
        const [last] = (await staff.call('getAuditLogs', []) as Array<{ action: string; details: string }>).filter((row) => row.action === 'DEVICE_REMOVED');
        expect(last.details).toContain('phone-lost');
        phone.close();
    });
});

const decodeTicketClinic = () => (device as any).options.clinic as string;
