import { beforeAll, describe, expect, it, vi } from 'vitest';
import { DatabaseService } from '../../main/services/DatabaseService';
import { BrowserDatabase } from './database';
import { loadSqlite, Sqlite3 } from './load-sqlite';

let sqlite3: Sqlite3;
beforeAll(async () => { sqlite3 = await loadSqlite(); });

const open = (bytes?: Uint8Array) => new BrowserDatabase(sqlite3, { bytes });

function people() {
    const db = open();
    db.exec('CREATE TABLE people (id INTEGER PRIMARY KEY, name TEXT UNIQUE, age INTEGER)');
    return db;
}

describe('BrowserDatabase, called like better-sqlite3', () => {
    it('binds positional, listed and named values', () => {
        const db = people();
        const insert = db.prepare('INSERT INTO people (name, age) VALUES (?, ?)');
        expect(insert.run('Asha', 30)).toEqual({ changes: 1, lastInsertRowid: 1 });
        insert.run(['Bala', 40]);
        db.prepare('INSERT INTO people (name, age) VALUES (@name, $age)').run({ name: 'Chitra', age: null, extra: 1 });
        expect(db.prepare('SELECT name FROM people WHERE age > :age').all({ age: 25 })).toEqual([{ name: 'Asha' }, { name: 'Bala' }]);
        expect(db.prepare('SELECT age FROM people WHERE name = ?').get('Chitra')).toEqual({ age: null });
        expect(db.prepare('SELECT age FROM people WHERE name = ?').get('Nobody')).toBeUndefined();
        expect([...db.prepare('SELECT id FROM people ORDER BY id').iterate()]).toHaveLength(3);
    });

    it('refuses what better-sqlite3 refuses', () => {
        const db = people();
        const insert = db.prepare('INSERT INTO people (name, age) VALUES (?, ?)');
        expect(() => insert.run('Asha')).toThrow(RangeError);
        expect(() => insert.run('Asha', 1, 2)).toThrow(RangeError);
        expect(() => insert.run('Asha', true)).toThrow(TypeError);
        expect(() => db.prepare('SELECT :who').get({})).toThrow('Missing named parameter "who"');
        expect(() => db.prepare('SELEC 1')).toThrow(expect.objectContaining({ name: 'SqliteError', code: 'SQLITE_ERROR' }));
    });

    it('reports errors with SQLite’s own message and code, and keeps working', () => {
        const db = people();
        const insert = db.prepare('INSERT INTO people (name) VALUES (?)');
        insert.run('Asha');
        expect(() => insert.run('Asha')).toThrow(expect.objectContaining({
            message: 'UNIQUE constraint failed: people.name', code: 'SQLITE_CONSTRAINT_UNIQUE'
        }));
        expect(insert.run('Bala').changes).toBe(1);
        expect(db.prepare('SELECT 1 AS one').run().changes).toBe(0);
    });

    it('nests transactions and rolls back only the part that failed', async () => {
        const db = people();
        const add = db.transaction((name: string) => db.prepare('INSERT INTO people (name) VALUES (?)').run(name));
        db.transaction(() => {
            add('Asha');
            expect(() => add('Asha')).toThrow('UNIQUE');
            add('Bala');
        }).immediate();
        expect(db.prepare('SELECT COUNT(*) AS n FROM people').get().n).toBe(2);
        expect(() => db.transaction(async () => undefined)()).toThrow('cannot return a promise');
        expect(db.inTransaction).toBe(false);
    });

    it('answers pragmas in both forms', () => {
        const db = people();
        db.pragma('user_version = 7');
        expect(db.pragma('user_version', { simple: true })).toBe(7);
        expect(db.pragma('foreign_keys')).toEqual([{ foreign_keys: 1 }]);
    });

    it('opens a copy of a database marked for write-ahead logging', () => {
        const db = people();
        const bytes = db.file.bytes().slice();
        bytes.fill(2, 18, 20);
        expect(open(bytes).prepare('SELECT COUNT(*) AS n FROM people').get().n).toBe(0);
        expect(bytes[18]).toBe(2); // the caller's copy is left alone
    });
});

describe('BrowserDatabase and expired outside records', () => {
    it('leaves no text of an expired record anywhere in the file', async () => {
        const db = open();
        const service = new DatabaseService();
        service.setDb(db);
        await service.migrate();
        // One record that fits its page, and one long enough to spill into others.
        for (const [marker, repeat] of [['short-outside-text', 1], ['long-outside-text', 2000]] as const) {
            service.storeFetchedRecord({ bundleJson: JSON.stringify({ text: marker.repeat(repeat) }), expiresAt: '2000-01-01 00:00:00' });
        }
        const file = () => Buffer.from(db.file.bytes());
        expect(file().includes('short-outside-text')).toBe(true);

        service.expireFetchedRecords();

        expect(file().includes('short-outside-text')).toBe(false);
        expect(file().includes('long-outside-text')).toBe(false);
        db.close();
    });
});

describe('BrowserDatabase, recording saves', () => {
    const count = (db: BrowserDatabase) => db.prepare('SELECT COUNT(*) AS n FROM people').get().n;

    it('takes a recorded save back, so the same work can run again', () => {
        const db = people();
        const before = db.file.bytes().slice();
        db.record();
        db.prepare('INSERT INTO people (name) VALUES (?)').run('Asha');
        const changes = db.takeChanges()!;
        expect(changes.pages.length).toBeGreaterThan(0);
        expect(count(db)).toBe(1);
        db.undo(changes);
        expect(db.file.bytes()).toEqual(before);
        expect(count(db)).toBe(0);
        db.prepare('INSERT INTO people (name) VALUES (?)').run('Asha');
        expect(count(db)).toBe(1);
    });

    it('records nothing for reads', () => {
        const db = people();
        db.record();
        count(db);
        expect(db.takeChanges()).toBeNull();
    });

    it('lets another copy catch up from the changed pages alone', () => {
        const writer = people();
        const reader = open(writer.file.bytes());
        for (const name of ['Asha', 'Bala']) {
            writer.record();
            writer.exec(`CREATE TABLE ${name} (note TEXT)`);
            writer.prepare('INSERT INTO people (name) VALUES (?)').run(name);
            const changes = writer.takeChanges()!;
            for (const { page } of changes.pages) reader.file.write(writer.file.page(page).slice(), page * 4096);
            reader.file.truncate(changes.sizeAfter);
            reader.reload();
            expect(reader.file.bytes()).toEqual(writer.file.bytes());
            expect(count(reader)).toBe(count(writer));
            expect(reader.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get().n).toBe(0);
        }
    });

    it('keeps nothing of a save that left a transaction open', () => {
        const db = people();
        const before = db.file.bytes().slice();
        db.record();
        db.exec('BEGIN');
        db.exec("INSERT INTO people (name) VALUES ('Asha')");
        expect(() => db.takeChanges()).toThrow('left a transaction open');
        expect(db.file.bytes()).toEqual(before);
        expect(count(db)).toBe(0);
    });
});

describe('BrowserDatabase under the records code', () => {
    it('builds the current schema and stores a patient', async () => {
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        const db = open();
        const service = new DatabaseService();
        service.setDb(db);
        await service.migrate({ skipBackup: true });
        expect(db.pragma('user_version', { simple: true })).toBe(DatabaseService.latestSchemaVersion());
        db.record();
        service.savePatient({ name: 'Made Up', age: 30, gender: 'Female', mobile: '9000000000' });
        expect(db.takeChanges()!.pages.length).toBeGreaterThan(0);
        expect(service.getPatients('9000000000')).toBeDefined();
        vi.restoreAllMocks();
    });
});
