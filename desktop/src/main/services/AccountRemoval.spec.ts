import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseService } from './DatabaseService';
import { TestDatabase } from '../testing/TestDatabase';
import { invokeDbMethod } from '../../shared/ipc-db-args';

const ADMIN = 1;
const BOSS = 30;
const ASHA = 31;
const RAVI = 20;

describe('nobody can lock a clinic out of its own accounts', () => {
    let db: TestDatabase;
    let service: DatabaseService;

    beforeEach(async () => {
        db = new TestDatabase();
        service = new DatabaseService();
        service.setDb(db);
        await service.migrate({ skipBackup: true });
        const add = db.prepare('INSERT INTO users (id, username, role, name, active) VALUES (?, ?, ?, ?, 1)');
        add.run(BOSS, 'boss', 'admin', 'Boss');
        add.run(ASHA, 'asha', 'admin', 'Asha');
        add.run(RAVI, 'ravi', 'receptionist', 'Ravi');
    });

    afterEach(() => db.close());

    const call = async (method: string, input: unknown, actor: number) =>
        invokeDbMethod(service, method, [input], actor) as any;
    const disable = (id: number, actor: number) => {
        const { role, name } = db.prepare('SELECT role, name FROM users WHERE id = ?').get(id) as any;
        return call('saveUser', { id, role, name, active: 0 }, actor);
    };
    const active = (id: number) => (db.prepare('SELECT active FROM users WHERE id = ?').get(id) as any)?.active;

    it('lets one admin disable another while one is left, from the form or the button', async () => {
        await disable(ASHA, BOSS);
        expect(active(ASHA)).toBe(0);
        await call('saveUser', { id: ASHA, role: 'admin', name: 'Asha', active: 1 }, BOSS);
        await call('deleteUser', ASHA, BOSS);
        expect(active(ASHA)).toBe(0);
    });

    it('refuses your own account on every path', async () => {
        await expect(disable(BOSS, BOSS)).rejects.toThrow('You cannot deactivate your own account.');
        await expect(call('deleteUser', BOSS, BOSS)).rejects.toThrow('You cannot deactivate your own account.');
        await expect(call('purgeUser', BOSS, BOSS)).rejects.toThrow('You cannot purge your own account.');
        expect(active(BOSS)).toBe(1);
    });

    it('keeps the last active organisation admin, whoever asks', async () => {
        await disable(ASHA, BOSS);
        await expect(disable(BOSS, RAVI)).rejects.toThrow('At least one organisation admin must remain.');
        await expect(call('deleteUser', BOSS, RAVI)).rejects.toThrow('At least one organisation admin must remain.');
        await expect(call('purgeUser', BOSS, RAVI)).rejects.toThrow('At least one organisation admin must remain.');
        expect(active(BOSS)).toBe(1);
        // Someone already disabled is not the last way in.
        await call('purgeUser', ASHA, BOSS);
        expect(active(ASHA)).toBeUndefined();
    });

    it('keeps the admin account, from the form too', async () => {
        db.prepare("INSERT INTO users (id, username, role, name, active) VALUES (?, 'admin', 'admin', 'Administrator', 1)").run(ADMIN);
        await expect(disable(ADMIN, BOSS)).rejects.toThrow('Cannot deactivate the admin user.');
        expect(active(ADMIN)).toBe(1);
    });

    it('records who saved or deactivated an account', async () => {
        await call('deleteUser', RAVI, BOSS);
        await disable(ASHA, BOSS);
        expect(db.prepare("SELECT action, user_id FROM audit_logs WHERE action LIKE 'USER_%' ORDER BY id").all())
            .toEqual([{ action: 'USER_DEACTIVATE', user_id: BOSS }, { action: 'USER_UPDATE', user_id: BOSS }]);
    });
});
