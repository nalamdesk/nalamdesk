import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as argon2 from 'argon2';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { connectorHost, ConnectorHost } from '../../main/sealed/connector-host';
import { createJournalServer } from '../../server/sealed-journal/http';
import { Journal } from '../../server/sealed-journal/journal';
import { JournalStore } from '../../server/sealed-journal/store';
import type { ClinicComputer, ConnectorModule, KeyWrapper } from '../../shared/sealed/connector';
import { decodeJoinRequest, decodeTicket, encodeTicket } from '../../shared/sealed/ticket';
import { loadSqlite } from '../engine/load-sqlite';
import { newDeviceKeys } from '../device/device-keys';
import { JournalClient } from '../device/journal-client';
import { MemoryStore } from '../device/local-store';
import { SealedDevice } from '../device/sealed-device';
import { signUp } from '../device/sign-up';
import { StaffSession } from '../device/staff';
import * as node from '../node/connector-device';
import { AskRecords, clinicComputer } from './clinic-computer';

/** A keychain stand-in that really changes the bytes. */
const keyStore: KeyWrapper = {
    protect: (value) => Buffer.from(value.map((b) => b ^ 0x5a)),
    unprotect: (value) => Buffer.from(value.map((b) => b ^ 0x5a))
};
const admin = { name: 'Dr. Test', username: 'doctor', password: 'a long test password' };

let root: string;
let origin: string;
let clinicId: string;
let app: ReturnType<typeof createJournalServer>;
let desk: SealedDevice;
let session: StaffSession;
let host: ConnectorHost;
let computer: ClinicComputer;

const held: boolean[] = [];
const newHost = () => connectorHost({
    onHold: (value) => held.push(value),
    dir: path.join(root, 'connector'), keyStore, service: origin, name: 'Reception PC',
    load: async () => (node as unknown as { default: ConnectorModule }).default
});

/** The requests the choice makes of the records worker, answered as it answers them. */
const records: AskRecords = (async (op: string, arg: any) => {
    switch (op) {
        case 'connector': return session.connector();
        case 'devices': return { self: desk.id, current: Object.keys(desk.devices.current), removed: Object.keys(desk.devices.former) };
        case 'approve': {
            await session.requireAdmin();
            const request = decodeJoinRequest(arg.request);
            const join = await desk.addDevice(request.device, request.publicKeys);
            return { device: request.device, ticket: encodeTicket({ clinic: clinicId, ...join }) };
        }
        case 'remove': return desk.removeDevice(arg.device);
        case 'chooseConnector': return session.chooseConnector(arg.device, arg.label);
        case 'removeConnector': return session.removeConnector();
        default: throw new Error(`Unexpected ${op}`);
    }
}) as AskRecords;

beforeAll(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sqlite3 = await loadSqlite();
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'clinic-computer-'));
    const store = new JournalStore(path.join(root, 'journal'));
    app = createJournalServer(new Journal(store, 300));
    origin = await app.listen({ port: 0, host: '127.0.0.1' });
    const keys = await newDeviceKeys();
    const { ticket } = await signUp({
        sqlite3, origin, invite: await store.createInvite(), device: { id: 'desk', ...keys }, admin
    });
    const { clinic, keys: clinicKeys, devices, seen } = decodeTicket(ticket);
    clinicId = clinic;
    desk = new SealedDevice({
        sqlite3, clinic, keys: clinicKeys, devices, seen, device: 'desk', signingKey: keys.signingKey, boxKey: keys.boxKey,
        journal: new JournalClient({ origin, clinic, device: 'desk', signingKey: keys.signingKey }),
        store: new MemoryStore()
    });
    await desk.open();
    session = new StaffSession(desk, (hash, password) => argon2.verify(hash, password));
    await session.signIn(admin.username, admin.password);
    host = newHost();
    computer = clinicComputer(records, host);
});

afterAll(async () => {
    await host.close();
    desk.close();
    await app.close();
    await fs.rm(root, { recursive: true, force: true });
});

const connectors = () => Object.keys(desk.devices.current).filter((id) => id.startsWith('connector-'));
const kept = () => fs.readdir(path.join(root, 'connector')).then((names) => names.length, () => 0);

describe('choosing the clinic computer', () => {
    let first: string;

    it('makes this computer a device of its own and saves the choice', async () => {
        expect(await computer.status()).toEqual({ chosen: null, here: { device: null, state: 'none', name: 'Reception PC' } });
        await computer.choose();
        const { chosen, here } = await computer.status();
        first = chosen!.device;
        expect(chosen).toEqual({ device: connectors()[0], label: 'Reception PC', removed: false });
        expect(here).toEqual({ device: first, state: 'running', name: 'Reception PC' });
        // Choosing it again sets nothing up again.
        await computer.choose();
        expect(connectors()).toEqual([first]);
    });

    it('opens the connector again when the app starts again', async () => {
        await host.close();
        host = newHost();
        computer = clinicComputer(records, host);
        await host.start();
        expect((await host.status()).state).toBe('running');
    });

    it('lets no one but an administrator choose or stop', async () => {
        await session.call('saveUser', [{ name: 'Front Desk', username: 'desk', password: 'temporary-1', role: 'receptionist' }]);
        await session.signIn('desk', 'temporary-1', 'my own words');
        await expect(session.chooseConnector(first, 'Mine')).rejects.toThrow('Only an administrator');
        await expect(computer.remove()).rejects.toThrow('Only an administrator');
        expect((await computer.status()).chosen!.device).toBe(first);
        await session.signIn(admin.username, admin.password);
        await expect(session.chooseConnector('desk', 'Mine')).rejects.toThrow('not been approved');
        await expect(session.chooseConnector('connector-000000', 'Mine')).rejects.toThrow('not been approved');
    });

    it('stops using it, removes it from the clinic and keeps nothing of it', async () => {
        expect(held.at(-1)).toBe(true);
        await computer.remove();
        expect(held.at(-1)).toBe(false);
        expect(await computer.status()).toEqual({ chosen: null, here: { device: null, state: 'none', name: 'Reception PC' } });
        expect(connectors()).toEqual([]);
        expect(await kept()).toBe(0);
    });

    it('forgets a connector that another device removed, and can be chosen afresh', async () => {
        await computer.choose();
        const second = (await computer.status()).chosen!.device;
        expect(second).not.toBe(first);
        await desk.removeDevice(second);
        await vi.waitFor(async () => expect((await host.status()).state).toBe('none'), { timeout: 5000 });
        expect(await kept()).toBe(0);
        expect((await computer.status()).chosen).toMatchObject({ device: second, removed: true });
        await computer.choose();
        expect((await computer.status()).chosen).toMatchObject({ removed: false });
        expect(connectors()).toHaveLength(1);
    });

    it('says where it cannot be chosen', async () => {
        const phone = clinicComputer(records);
        expect((await phone.status()).here).toBeNull();
        await expect(phone.choose()).rejects.toThrow('desktop app');
    });
});
