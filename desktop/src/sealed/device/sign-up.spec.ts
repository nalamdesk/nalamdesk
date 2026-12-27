import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createJournalServer } from '../../server/sealed-journal/http';
import { Journal } from '../../server/sealed-journal/journal';
import { JournalStore } from '../../server/sealed-journal/store';
import { NO_ENTRY, seal } from '../../shared/sealed/envelope';
import { formatRecoveryCode, readRecoveryCode, recoveryLocator } from '../../shared/sealed/recovery';
import { decodeTicket, importClinicKey } from '../../shared/sealed/ticket';
import { BrowserDatabase } from '../engine/database';
import { loadSqlite, Sqlite3 } from '../engine/load-sqlite';
import { newDeviceKeys } from './device-keys';
import { JournalClient } from './journal-client';
import { MemoryStore } from './local-store';
import { SealedDevice } from './sealed-device';
import { openExport, sealExport } from './export-file';
import { assertRecoveryCodeOf, endUsedRecoveries, endUsedRecovery, recover, replaceRecoveryCodes, restore, signUp } from './sign-up';

let sqlite3: Sqlite3;
let root: string;
let url: string;
let app: ReturnType<typeof createJournalServer>;
let store: JournalStore;
const opened: Array<{ close(): void }> = [];

beforeAll(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    sqlite3 = await loadSqlite();
});

beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'sealed-sign-up-'));
    store = new JournalStore(root);
    app = createJournalServer(new Journal(store, 300));
    url = await app.listen({ port: 0, host: '127.0.0.1' });
});

afterEach(async () => {
    opened.splice(0).forEach((device) => device.close());
    await app.close();
    await fs.rm(root, { recursive: true, force: true });
});

const desk = { userId: 1, facilityId: 1 };

async function newDevice(id: string) {
    return { id, ...await newDeviceKeys() };
}

/** Opens a device with what its join code carries, as the screens will. */
async function open(device: Awaited<ReturnType<typeof newDevice>>, code: string) {
    const { clinic, keys, devices, former, seen } = decodeTicket(code);
    const sealed = new SealedDevice({
        sqlite3, clinic, keys, devices, former, seen, device: device.id, signingKey: device.signingKey, boxKey: device.boxKey,
        journal: new JournalClient({ origin: url, clinic, device: device.id, signingKey: device.signingKey }),
        store: new MemoryStore()
    });
    opened.push(sealed);
    await sealed.open();
    return sealed;
}

const register = (on: SealedDevice, name: string, mobile: string) =>
    on.call('savePatient', [{ name, age: 30, gender: 'Female', mobile }], desk);
const found = async (on: SealedDevice, mobile: string) =>
    ((await on.call('getPatients', [mobile], desk)) as any[]).map((p) => p.name);

const admin = { name: 'Dr. Test', username: 'doctor', password: 'a long test password' };

async function newClinic() {
    const first = await newDevice('desk');
    const invite = await store.createInvite();
    const made = await signUp({ sqlite3, origin: url, invite, device: first, admin });
    return { first, invite, ...made, recoveryCode: made.recoveryCodes[0] };
}

const recoveryIds = (device: SealedDevice) => Object.keys(device.devices.current).filter((id) => id.startsWith('recovery-'));

/** A new device brought back with `code`, which is then ended, as the apps do. */
async function comeBack(name: string, code: string) {
    const device = await newDevice(name);
    const { ticket, used } = await recover({ sqlite3, origin: url, code, device });
    const sealed = await open(device, ticket);
    await endUsedRecovery(sealed, used);
    return { sealed, used };
}

describe('signing up a clinic', () => {
    it('makes empty records that only the clinic can open', async () => {
        const { first, ticket, recoveryCode } = await newClinic();
        const a = await open(first, ticket);
        await register(a, 'Zubeida Testcase', '9111100000');
        expect(await found(a, '9111100000')).toEqual(['Zubeida Testcase']);

        // Nothing the service holds gives away the key, the code or a patient.
        const { keys } = decodeTicket(ticket);
        const secrets = [Buffer.from(keys[0]), Buffer.from(keys[0]).toString('base64url'), recoveryCode,
            recoveryCode.replace(/-/g, ''), Buffer.from(await readRecoveryCode(recoveryCode)), 'Zubeida'];
        for (const file of await fs.readdir(root, { recursive: true, withFileTypes: true })) {
            if (!file.isFile()) continue;
            const contents = await fs.readFile(path.join(file.parentPath, file.name));
            for (const secret of secrets) expect(contents.includes(secret)).toBe(false);
        }
    });

    it('takes an invitation once', async () => {
        const { invite } = await newClinic();
        const second = await newDevice('desk');
        await expect(signUp({ sqlite3, origin: url, invite, device: second, admin })).rejects.toThrow('That invitation has been used');
        await expect(signUp({ sqlite3, origin: url, invite: 'x'.repeat(22), device: second, admin })).rejects.toThrow('Signing up needs an invitation');
    });

    it('succeeds when sent again because the reply was lost', async () => {
        const invite = await store.createInvite();
        const first = await newDevice('desk');
        let lost = false;
        const losingOneReply: typeof fetch = async (input, init) => {
            const response = await fetch(input, init);
            if (lost || init?.method !== 'POST') return response;
            lost = true;
            throw new TypeError('connection dropped');
        };
        const { ticket } = await signUp({ sqlite3, origin: url, invite, device: first, admin, fetch: losingOneReply });
        expect(lost).toBe(true);
        await register(await open(first, ticket), 'Meena Testcase', '9222200000');
    });
});

describe('recovery codes', () => {
    it('brings the records back to a new device after every other one is lost', async () => {
        const { first, ticket, recoveryCode } = await newClinic();
        const a = await open(first, ticket);
        await register(a, 'Zubeida Testcase', '9111100000');
        a.close();

        // Typed back from paper: small letters and spaces.
        const typed = recoveryCode.toLowerCase().replace(/-/g, ' ');
        const next = await newDevice('new-laptop');
        const b = await open(next, (await recover({ sqlite3, origin: url, code: typed, device: next })).ticket);
        expect(await found(b, '9111100000')).toEqual(['Zubeida Testcase']);
        await register(b, 'Meena Testcase', '9222200000');
    });

    it('still works after removals have changed the clinic key', async () => {
        const { first, ticket, recoveryCode } = await newClinic();
        const a = await open(first, ticket);
        for (const id of ['doctor', 'nurse']) {
            await a.addDevice(id, (await newDevice(id)).publicKeys);
            await register(a, `Patient before removing ${id}`, id === 'doctor' ? '9111100000' : '9222200000');
            await a.removeDevice(id);
        }
        await register(a, 'Patient after', '9333300000');

        const next = await newDevice('new-laptop');
        const b = await open(next, (await recover({ sqlite3, origin: url, code: recoveryCode, device: next })).ticket);
        for (const mobile of ['9111100000', '9222200000', '9333300000']) expect(await found(b, mobile)).toHaveLength(1);
        await b.removeDevice('desk');
        await register(b, 'Patient on the new one', '9444400000');
        await expect(register(a, 'Too late', '9555500000')).rejects.toThrow('removed from the organisation');

        // The same paper, a third time over.
        const third = await newDevice('spare');
        const c = await open(third, (await recover({ sqlite3, origin: url, code: recoveryCode, device: third })).ticket);
        expect(await found(c, '9444400000')).toHaveLength(1);
    });

    it('is checked against the clinic it is used on', async () => {
        const mine = await newClinic();
        const other = await newClinic();
        const { clinic, devices } = decodeTicket(mine.ticket);
        await assertRecoveryCodeOf(clinic, devices, url, mine.recoveryCode);
        await expect(assertRecoveryCodeOf(clinic, devices, url, other.recoveryCode)).rejects.toThrow('another organisation');
    });

    const clientOf = (clinic: string, device: Awaited<ReturnType<typeof newDevice>>) =>
        new JournalClient({ origin: url, clinic, device: device.id, signingKey: device.signingKey });
    const recoveries = () => fs.readdir(path.join(root, '.recovery'));
    const filed = async (codes: string[]) => (await Promise.all(codes.map(recoveryLocator))).sort();

    it('is one of five, and each works once', async () => {
        const { first, ticket, recoveryCodes } = await newClinic();
        expect(new Set(recoveryCodes).size).toBe(5);
        expect((await recoveries()).sort()).toEqual(await filed(recoveryCodes));
        const a = await open(first, ticket);
        await register(a, 'Zubeida Testcase', '9111100000');
        a.close();

        const { sealed: b } = await comeBack('new-laptop', recoveryCodes[2]);
        expect(recoveryIds(b)).toHaveLength(4);
        expect((await recoveries()).sort()).toEqual(await filed(recoveryCodes.filter((_, i) => i !== 2)));
        await expect(comeBack('again', recoveryCodes[2])).rejects.toThrow('No organisation has that recovery code');
        await register(b, 'Meena Testcase', '9222200000');
        b.close();

        // The others still work, and see what was saved since.
        const { sealed: c } = await comeBack('spare', recoveryCodes[4]);
        expect(await found(c, '9222200000')).toHaveLength(1);
        expect(recoveryIds(c)).toHaveLength(3);
    });

    it('that could not be ended stays to be tried again, beside any other', async () => {
        const { first, ticket } = await newClinic();
        const a = await open(first, ticket);
        const [one, two] = recoveryIds(a);
        vi.spyOn(a, 'removeRecovery').mockRejectedValue(new Error('No connection to the service'));
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        expect(await endUsedRecoveries(a, [one, two])).toEqual([one, two]);
        vi.mocked(a.removeRecovery).mockRestore();
        expect(await endUsedRecoveries(a, [one, two])).toEqual([]);
        expect(recoveryIds(a)).toHaveLength(3);
        expect(await recoveries()).toHaveLength(3);
    });

    it('is kept when it is the last one, so that something still opens the records', async () => {
        const { first, ticket, recoveryCodes } = await newClinic();
        const a = await open(first, ticket);
        const [last, ...rest] = recoveryIds(a);
        await a.removeRecovery(...rest);
        await endUsedRecovery(a, last);
        expect(recoveryIds(a)).toEqual([last]);
        await expect(a.removeRecovery(last)).rejects.toThrow('keeps one recovery code');
        expect(await recoveries()).toHaveLength(1);
        expect(await filed(recoveryCodes)).toEqual(expect.arrayContaining(await recoveries()));
    });

    it('can be replaced by five new ones, which ends every old one', async () => {
        const { first, ticket, recoveryCodes } = await newClinic();
        const { clinic } = decodeTicket(ticket);
        const a = await open(first, ticket);
        await register(a, 'Zubeida Testcase', '9111100000');
        const locator = await recoveryLocator(recoveryCodes[0]);
        const before = await fs.readFile(path.join(root, '.recovery', locator));
        const oldList = a.devices.current;

        let shown: string[] = [];
        await replaceRecoveryCodes({ clinic, device: a, journal: clientOf(clinic, first), keep: async (codes) => { shown = codes; } });
        expect(shown).toHaveLength(5);
        for (const code of shown) expect(code).toMatch(/^([0-9A-Z]{4}-){6}[0-9A-Z]{4}$/);
        expect(recoveryIds(a)).toHaveLength(5);
        expect((await recoveries()).sort()).toEqual(await filed(shown));
        await register(a, 'Meena Testcase', '9222200000');

        const next = await newDevice('new-laptop');
        await expect(recover({ sqlite3, origin: url, code: recoveryCodes[0], device: next })).rejects.toThrow('No organisation has that recovery code');
        const b = await open(next, (await recover({ sqlite3, origin: url, code: shown[3], device: next })).ticket);
        expect(await found(b, '9222200000')).toHaveLength(1);
        await assertRecoveryCodeOf(clinic, a.devices.current, url, shown[0]);

        // Even if the service brought an old one back, it opens nothing now.
        await fs.writeFile(path.join(root, '.recovery', locator), before);
        await expect(recover({ sqlite3, origin: url, code: recoveryCodes[0], device: await newDevice('thief') })).rejects.toThrow('used or replaced');
        await expect(assertRecoveryCodeOf(clinic, a.devices.current, url, recoveryCodes[0])).rejects.toThrow('used or replaced');
        // It would have passed on the list from before.
        await assertRecoveryCodeOf(clinic, oldList, url, recoveryCodes[0]);
    });

    it('keeps the old codes when the new ones cannot all be filed', async () => {
        const { first, ticket, recoveryCodes } = await newClinic();
        const { clinic } = decodeTicket(ticket);
        const a = await open(first, ticket);
        const journal = clientOf(clinic, first);
        const put = journal.putRecovery.bind(journal);
        let calls = 0;
        vi.spyOn(journal, 'putRecovery').mockImplementation(async (...args) => {
            if (++calls === 3) throw new Error('No connection to the service');
            return put(...args);
        });
        const keep = vi.fn();
        await expect(replaceRecoveryCodes({ clinic, device: a, journal, keep })).rejects.toThrow('No connection');
        expect(keep).not.toHaveBeenCalled();
        expect(recoveryIds(a)).toHaveLength(5);
        expect((await recoveries()).sort()).toEqual(await filed(recoveryCodes));
        await comeBack('new-laptop', recoveryCodes[0]);
    });

    it('is filed only for a recovery device of the clinic, under a name nobody has', async () => {
        const mine = await newClinic();
        const other = await newClinic();
        const { clinic, devices } = decodeTicket(mine.ticket);
        const journal = clientOf(clinic, mine.first);
        const holder = Object.keys(devices).find((id) => id.startsWith('recovery-'))!;
        const taken = await recoveryLocator(other.recoveryCode);
        const free = await recoveryLocator(await formatRecoveryCode(new Uint8Array(16).fill(9)));
        await expect(journal.putRecovery('desk', free, new Uint8Array(40))).rejects.toThrow('not a recovery device');
        // One each: the device already has one, and another clinic's name is taken.
        await expect(journal.putRecovery(holder, free, new Uint8Array(40))).rejects.toThrow('Make a new recovery code');
        const a = await open(mine.first, mine.ticket);
        await a.addDevice('recovery-second', (await newDevice('x')).publicKeys);
        await expect(journal.putRecovery('recovery-second', taken, new Uint8Array(40))).rejects.toThrow('Make a new recovery code');
        await journal.putRecovery('recovery-second', free, new Uint8Array(40));
        expect(await recoveries()).toHaveLength(11);
        await expect(a.removeRecovery('desk')).rejects.toThrow('keeps one recovery code');
    });

    it('cannot be removed by a device', async () => {
        const { first, ticket } = await newClinic();
        const a = await open(first, ticket);
        const recovery = Object.keys(a.devices.current).find((id) => id !== 'desk')!;
        await expect(a.removeDevice(recovery)).rejects.toThrow('cannot be removed');
    });

    it('refuses a mistyped code before asking the service, and a code no clinic has', async () => {
        const { recoveryCode } = await newClinic();
        const device = await newDevice('new-laptop');
        const slip = (recoveryCode[0] === '7' ? '8' : '7') + recoveryCode.slice(1);
        const ask = vi.fn();
        await expect(recover({ sqlite3, origin: url, code: slip, device, fetch: ask })).rejects.toThrow('not a recovery code');
        expect(ask).not.toHaveBeenCalled();
        const other = await formatRecoveryCode(new Uint8Array(16).fill(5));
        await expect(recover({ sqlite3, origin: url, code: other, device })).rejects.toThrow('No organisation has that recovery code');
    });

    it('reads back what it prints, and forgives look-alike letters', async () => {
        for (const fill of [0, 1, 127, 255]) {
            const secret = new Uint8Array(16).fill(fill);
            const code = await formatRecoveryCode(secret);
            expect(code).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){6}[0-9A-HJKMNP-TV-Z]{4}$/);
            expect(await readRecoveryCode(code.replace(/0/g, 'O').replace(/1/g, 'l'))).toEqual(secret);
            expect(await recoveryLocator(code)).toMatch(/^[A-Za-z0-9_-]{22}$/);
        }
    });
});

// Each test makes slow keys on purpose, and one packs megabytes.
describe('an export file', { timeout: 30_000 }, () => {
    const password = 'a long export password';

    it('starts a new clinic holding the same records and accounts, under a new code', async () => {
        const made = await newClinic();
        const first = await open(made.first, made.ticket);
        await register(first, 'Zubeida Testcase', '9111100000');
        const file = await sealExport(password, await first.copy());
        expect(Buffer.from(file).includes('Zubeida')).toBe(false);

        const next = await newDevice('spare');
        const again = await restore({ sqlite3, origin: url, invite: await store.createInvite(), device: next, file, password });
        expect(again.recoveryCodes).not.toContain(made.recoveryCodes[0]);
        expect(decodeTicket(again.ticket).clinic).not.toBe(decodeTicket(made.ticket).clinic);
        const restored = await open(next, again.ticket);
        expect(await found(restored, '9111100000')).toEqual(['Zubeida Testcase']);
        const log = await restored.run((records) => records.getAuditLogs(-1) as Array<{ action: string }>);
        expect(log.map((row) => row.action)).toContain('RECORDS_RESTORED');
    });

    it('opens only with its password, and only unchanged', async () => {
        const made = await newClinic();
        const first = await open(made.first, made.ticket);
        const file = await sealExport(password, await first.copy());
        await expect(openExport('another long password', file)).rejects.toThrow('Wrong password');
        const changed = file.slice();
        changed[changed.length - 1] ^= 1;
        await expect(openExport(password, changed)).rejects.toThrow('damaged');
        await expect(openExport(password, new TextEncoder().encode('not an export'))).rejects.toThrow('not a NalamDesk export');
        await expect(sealExport('too short', await first.copy())).rejects.toThrow('at least 12');
    });

    it('is refused without spending the invitation when a newer NalamDesk made it, or nobody could run the clinic', async () => {
        const made = await newClinic();
        const first = await open(made.first, made.ticket);
        const bytes = await first.copy();
        const changed = async (sql: string) => {
            const db = new BrowserDatabase(sqlite3, { bytes });
            try {
                db.exec(sql);
                return await sealExport(password, db.file.bytes());
            } finally {
                db.close();
            }
        };
        const invite = await store.createInvite();
        const attempt = async (file: Uint8Array) =>
            restore({ sqlite3, origin: url, invite, device: await newDevice('spare'), file, password });
        await expect(attempt(await changed('PRAGMA user_version = 100000'))).rejects.toThrow('SCHEMA_TOO_NEW');
        await expect(attempt(await changed('UPDATE users SET active = 0'))).rejects.toThrow('no administrator');
        expect(await store.hasInvite(invite)).toBe(true);
    });

    it('can be much larger than an empty clinic', async () => {
        const made = await newClinic();
        const first = await open(made.first, made.ticket);
        const db = new BrowserDatabase(sqlite3, { bytes: await first.copy() });
        // Random bytes do not compress: more than the service once took at sign-up.
        db.exec('CREATE TABLE filler (x BLOB); INSERT INTO filler VALUES (randomblob(9000000))');
        const file = await sealExport(password, db.file.bytes());
        db.close();
        await restore({ sqlite3, origin: url, invite: await store.createInvite(), device: await newDevice('spare'), file, password });
    });
});

describe('a device’s keys', () => {
    it('are made again when one starts with a zero byte, which one WebKit build refuses', async () => {
        const { subtle } = globalThis.crypto;
        const real = subtle.exportKey.bind(subtle);
        let exports = 0;
        const spy = vi.spyOn(subtle, 'exportKey').mockImplementation((async (format: any, key: CryptoKey) => {
            const out = await real(format, key) as ArrayBuffer;
            if (++exports === 1) new Uint8Array(out)[0] = 0;
            return out;
        }) as any);
        try {
            const made = await newDeviceKeys();
            // Both keys twice, or more when a real one starts with a zero too.
            expect(exports).toBeGreaterThanOrEqual(4);
            expect(made.publicKeys[0]).not.toBe(0);
        } finally {
            spy.mockRestore();
        }
    });
});

describe('the sign-up route', () => {
    const post = (body: unknown, invite: string) => fetch(`${url}/v1/clinics`, {
        method: 'POST', headers: { authorization: `Invite ${invite}`, 'content-type': 'application/json' }, body: JSON.stringify(body)
    });

    it('refuses what is not a clinic, without spending the invitation', async () => {
        const invite = await store.createInvite();
        const key = Buffer.alloc(64, 1).toString('base64url');
        const whole = {
            clinic: 'c1', devices: { desk: key }, snapshot: Buffer.alloc(100).toString('base64url'),
            recoveries: [{ device: 'recovery-1', locator: 'a'.repeat(22), sealed: 'aaaa' }]
        };
        const [one] = whole.recoveries;
        for (const body of [{}, whole, { ...whole, clinic: '../c1' }, { ...whole, devices: {} },
            { ...whole, recoveries: [] }, { ...whole, recoveries: Array(6).fill(one) },
            { ...whole, recoveries: [{ ...one, locator: '../../etc' }] }, { ...whole, recoveries: [{ ...one, device: '../../etc' }] }]) {
            expect((await post(body, invite)).status).toBe(400);
        }
        await signUp({ sqlite3, origin: url, invite, device: await newDevice('desk'), admin });
    });

    it('leaves no recovery behind when one of them cannot be filed, and can then be sent again', async () => {
        const other = await newClinic();
        const invite = await store.createInvite();
        let sent: any;
        await signUp({
            sqlite3, origin: url, invite, device: await newDevice('desk'), admin,
            fetch: async (_input, init) => { sent = JSON.parse(String(init!.body)); return new Response(null, { status: 201 }); }
        });
        const filed = async () => (await fs.readdir(path.join(root, '.recovery'))).length;
        const taken = await recoveryLocator(other.recoveryCodes[0]);
        const clash = { ...sent, recoveries: sent.recoveries.map((one: any, i: number) => i === 3 ? { ...one, locator: taken } : one) };
        expect((await post(clash, invite)).status).toBe(409);
        expect(await filed()).toBe(5); // the other clinic's
        expect((await post(sent, invite)).status).toBe(201);
        expect(await filed()).toBe(10);
        // Sent again with one changed, the clinic that now exists keeps its own.
        expect((await post(clash, invite)).status).toBe(409);
        expect(await filed()).toBe(10);
    });

    it('will not hand a taken clinic id to another invitation', async () => {
        const { ticket } = await newClinic();
        const { clinic } = decodeTicket(ticket);
        const thief = await newDevice('desk');
        let sent: any;
        await signUp({
            sqlite3, origin: url, invite: await store.createInvite(), device: thief, admin,
            fetch: async (_input, init) => { sent = JSON.parse(String(init!.body)); return new Response(null, { status: 201 }); }
        });
        const header = { v: 1 as const, c: clinic, k: 'snapshot' as const, n: 0, p: NO_ENTRY, d: 'desk', e: 0, size: 1 };
        const snapshot = await seal(await importClinicKey(new Uint8Array(32)), thief.signingKey, header, new Uint8Array(1));
        const answer = await post({ ...sent, clinic, snapshot: Buffer.from(snapshot).toString('base64url') }, await store.createInvite());
        expect(answer.status).toBe(409);
    });
});
