import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseService } from '../main/services/DatabaseService';
import { TestDatabase } from '../main/testing/TestDatabase';
import { ServerAuthStore, SIGNING_KEY_SECRET, TLS_SECRET } from './auth-store';
import {
    ensureRelayKeys, forgetKeysForHosting, keepReplacedKeys, readRelayKeys, replacedKeys, replaceServerKeys
} from './relay-keys';
import { loadOrCreateTls } from './tls';

describe('the keys of a server', () => {
    let root: string;
    let database: TestDatabase;
    let store: ServerAuthStore;

    async function open(file: string): Promise<TestDatabase> {
        const db = new TestDatabase(file);
        const service = new DatabaseService();
        service.setDb(db);
        await service.migrate({ skipBackup: true });
        return db;
    }

    beforeEach(async () => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'nalamdesk-keys-'));
        database = await open(path.join(root, 'live.db'));
        store = new ServerAuthStore(() => database);
    });

    afterEach(() => {
        database.close();
        fs.rmSync(root, { recursive: true, force: true });
    });

    /** What `start` serves from a computer's data folder. */
    const serve = (computer = 'one') => loadOrCreateTls({
        dataDir: path.join(root, computer),
        vault: { read: () => store.readSecret(TLS_SECRET), write: (value) => store.writeSecret(TLS_SECRET, value) }
    });

    /** A copy of the database as a backup made now would hold it. */
    function backup(name: string): string {
        const file = path.join(root, `${name}.db`);
        database.exec(`VACUUM INTO '${file}'`);
        return file;
    }

    /** What BackupService.restoreLocalBackup does with the keys around swapping the files. */
    function restore(file: string): void {
        const live = replacedKeys(database);
        database.close();
        const next = path.join(root, `restored-${crypto.randomUUID()}.db`);
        fs.copyFileSync(file, next);
        database = new TestDatabase(next);
        keepReplacedKeys(database, live);
    }

    describe('relay keys', () => {
        it('are made once: an Ed25519 key for the name and a certificate of their own', () => {
            expect(readRelayKeys(store)).toBeNull();
            const keys = ensureRelayKeys(store, { hosted: false });
            expect(crypto.createPrivateKey(keys.sshKey).asymmetricKeyType).toBe('ed25519');
            const cert = new crypto.X509Certificate(keys.tls.cert);
            expect(cert.checkPrivateKey(crypto.createPrivateKey(keys.tls.key))).toBe(true);
            expect(keys.tls.key).not.toBe(serve().key);
            expect(ensureRelayKeys(store, { hosted: false })).toEqual(keys);
        });

        it('are never made on a hosted server', () => {
            expect(() => ensureRelayKeys(store, { hosted: true })).toThrow(/hosted/);
            expect(readRelayKeys(store)).toBeNull();
        });

        it('travel with a backup to another computer', () => {
            const keys = ensureRelayKeys(store, { hosted: false });
            const file = backup('clinic');
            database.exec('DELETE FROM server_secrets');
            restore(file);
            expect(readRelayKeys(store)).toEqual(keys);
        });
    });

    describe('replacing them', () => {
        it('serves a new certificate although the files hold the old one, and ends every access token', () => {
            const before = serve();
            const signing = store.getOrCreateSecret(SIGNING_KEY_SECRET);

            replaceServerKeys(store);
            const after = serve();

            expect(after.key).not.toBe(before.key);
            expect(fs.readFileSync(path.join(root, 'one', 'tls', 'server.key'), 'utf8')).toBe(after.key);
            expect(serve().fingerprint256).toBe(after.fingerprint256);
            expect(store.getOrCreateSecret(SIGNING_KEY_SECRET)).not.toBe(signing);
            expect(readRelayKeys(store)).toBeNull();
        });

        it('ends every session, not only the access tokens', () => {
            database.prepare(`INSERT INTO server_sessions (id, user_id, refresh_hash, credential_stamp, created_at, last_used_at, expires_at, absolute_expires_at)
                VALUES ('s1', 1, 'h', 'p', 1, 1, 9e15, 9e15)`).run();
            replaceServerKeys(store, 2000);
            expect(database.prepare('SELECT revoked_at, revoked_reason FROM server_sessions').get())
                .toMatchObject({ revoked_at: expect.any(Number), revoked_reason: 'keys_replaced' });
        });

        it('changes nothing when it cannot finish', () => {
            const keys = ensureRelayKeys(store, { hosted: false });
            const before = serve();
            database.exec('ALTER TABLE join_codes RENAME TO join_codes_away');

            expect(() => replaceServerKeys(store, 2000)).toThrow();

            expect(readRelayKeys(store)).toEqual(keys);
            expect(serve().fingerprint256).toBe(before.fingerprint256);
            expect(replacedKeys(database)).toBeNull();
        });

        it('replaces relay keys that exist', () => {
            const keys = ensureRelayKeys(store, { hosted: false });
            replaceServerKeys(store);
            const next = readRelayKeys(store)!;
            expect(next.sshKey).not.toBe(keys.sshKey);
            expect(next.tls.key).not.toBe(keys.tls.key);
        });

        it('is not undone by restoring an older backup', () => {
            const old = ensureRelayKeys(store, { hosted: false });
            const stolen = serve();
            const file = backup('stolen');

            replaceServerKeys(store, 2000);
            const keys = readRelayKeys(store);
            const current = serve();
            restore(file);

            expect(readRelayKeys(store)).toEqual(keys);
            expect(readRelayKeys(store)!.sshKey).not.toBe(old.sshKey);
            expect(serve().fingerprint256).toBe(current.fingerprint256);
            expect(serve().fingerprint256).not.toBe(stolen.fingerprint256);
            // A second restore of it is no different.
            restore(file);
            expect(readRelayKeys(store)).toEqual(keys);
        });

        it('leaves a backup\'s keys alone on a computer that never replaced any', () => {
            const clinic = serve();
            const file = backup('clinic');
            database.exec('DELETE FROM server_secrets');
            expect(serve('new-computer').fingerprint256).not.toBe(clinic.fingerprint256);

            restore(file);
            expect(serve('new-computer').fingerprint256).toBe(clinic.fingerprint256);
        });
    });

    describe('hosting', () => {
        it('keeps none of the keys the clinic came with, and a move back gets new ones', () => {
            const relay = ensureRelayKeys(store, { hosted: false });
            const own = serve();

            forgetKeysForHosting(store, 1000);
            expect(readRelayKeys(store)).toBeNull();
            expect(store.readSecret(TLS_SECRET)).not.toContain('PRIVATE KEY');

            // Back on the computer it left, whose files still hold the old key.
            const file = backup('hosted');
            restore(file);
            expect(serve().key).not.toBe(own.key);
            expect(ensureRelayKeys(store, { hosted: false }).sshKey).not.toBe(relay.sshKey);
        });

        it('wins over keys the computer replaced before it was hosted', () => {
            replaceServerKeys(store, 1000);
            const before = serve();
            const original = backup('original');
            forgetKeysForHosting(store, 2000);
            const hosted = backup('hosted');

            restore(original);
            restore(hosted);
            expect(serve().key).not.toBe(before.key);
        });

        it('changes nothing on the next start', () => {
            forgetKeysForHosting(store, 1000);
            forgetKeysForHosting(store, 2000);
            expect(replacedKeys(database)!.at).toBe(1000);
        });
    });
});
