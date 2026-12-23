import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
// The desktop's client against this API, so the two cannot drift apart.
import { CloudBackupService } from '../../../desktop/src/main/cloud/CloudBackupService';
import { NOW, setup } from './helpers.js';

const CODE_A = '00112233-44556677-8899AABB-CCDDEEFF';
const CODE_B = 'AAAAAAAA-BBBBBBBB-CCCCCCCC-DDDDDDDD';
const NEW_CODE = '12341234-12341234-12341234-12341234';

/** A key store only this "computer" can unwrap with. */
function keyStore() {
    const secret = crypto.randomBytes(32);
    return {
        status: () => ({ available: true, provider: 'test' }),
        protect(value: Buffer) {
            const iv = crypto.randomBytes(12);
            const cipher = crypto.createCipheriv('aes-256-gcm', secret, iv);
            const data = Buffer.concat([cipher.update(value), cipher.final()]);
            return Buffer.concat([iv, cipher.getAuthTag(), data]);
        },
        unprotect(value: Buffer) {
            const decipher = crypto.createDecipheriv('aes-256-gcm', secret, value.subarray(0, 12));
            decipher.setAuthTag(value.subarray(12, 28));
            return Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]);
        }
    };
}

describe('the desktop client against the backup API', () => {
    let cloud: ReturnType<typeof setup>;
    let folder: string;

    beforeEach(() => {
        // The client only follows HTTPS storage links.
        cloud = setup({ storageBase: 'https://storage.test' });
        folder = fs.mkdtempSync(path.join(os.tmpdir(), 'nd-backup-'));
    });
    afterEach(() => fs.rmSync(folder, { recursive: true, force: true }));

    const fetchFn = (async (input: string, init: RequestInit = {}) => {
        const url = new URL(input);
        if (url.pathname.startsWith('/storage/')) {
            const body = init.body ? new Uint8Array(await new Response(init.body).arrayBuffer()) : new Uint8Array();
            const result = await cloud.storage.handle(init.method ?? 'GET', input, body);
            return new Response(result.body ?? null, { status: result.status });
        }
        return cloud.app.request(input, init);
    }) as typeof fetch;

    /** One clinic computer: its saved state, key store and current recovery code. */
    function computer(code: string, options: { store?: ReturnType<typeof keyStore>; saved?: string | null } = {}) {
        const state = { value: options.saved ?? null as string | null };
        const vault = { code };
        const service = new CloudBackupService({
            baseUrl: () => 'http://127.0.0.1:9',
            keyStore: options.store ?? keyStore(),
            state: { read: () => state.value, write: (value) => { state.value = value; } },
            vault: {
                verifyRecoveryCode: async (typed) => typed === vault.code,
                recoveryFingerprint: () => crypto.createHash('sha256').update(vault.code).digest('hex')
            },
            fetchFn,
            nowMs: () => cloud.clock.now
        });
        return { service, state, vault };
    }

    const enable = (service: CloudBackupService, code: string) =>
        service.enable({ recoveryCode: code, clinicName: 'Sunrise Clinic', phone: '+91 90000 00001' });

    function backupFile(text: string): string {
        const file = path.join(folder, `${crypto.randomUUID()}.ndbackup`);
        fs.writeFileSync(file, text);
        return file;
    }

    async function approveAll(): Promise<void> {
        for (const clinic of await cloud.store.listClinics()) await cloud.store.setStatus(clinic.backupId, 'active', NOW);
    }

    async function restore(service: CloudBackupService, code: string): Promise<string> {
        const [latest] = await service.listCopies(code);
        const destination = path.join(folder, 'restored.ndbackup');
        await service.download(code, latest!.versionId, destination);
        return fs.readFileSync(destination, 'utf8');
    }

    it('waits for approval, then uploads and restores with the recovery code alone', async () => {
        const clinic = computer(CODE_A);
        expect(await enable(clinic.service, CODE_A)).toMatchObject({ enabled: true, status: 'pending' });
        expect(await clinic.service.uploadFile(backupFile('first'))).toBe(false);
        expect(cloud.storage.objects.size).toBe(0);

        await approveAll();
        expect(await clinic.service.uploadFile(backupFile('second'))).toBe(true);
        expect(clinic.service.status()).toMatchObject({ status: 'active', needs: null, lastError: null });
        expect(clinic.service.overdue()).toBe(false);

        // A new computer: no vault, no saved state, only the code as printed or typed loosely.
        const fresh = new CloudBackupService({
            baseUrl: () => 'http://127.0.0.1:9', keyStore: keyStore(),
            state: { read: () => null, write: () => undefined }, fetchFn, nowMs: () => cloud.clock.now
        });
        expect(await restore(fresh, CODE_A.toLowerCase().replace(/-/g, ' '))).toBe('second');
        expect(fs.statSync(path.join(folder, 'restored.ndbackup')).mode & 0o077).toBe(0);
    });

    it('refuses to turn on without the current recovery code', async () => {
        const clinic = computer(CODE_A);
        await expect(enable(clinic.service, CODE_B)).rejects.toThrow('not this clinic\'s current recovery code');
        expect(await cloud.store.listClinics()).toHaveLength(0);
        expect(clinic.state.value).toBeNull();
    });

    it('never lets one clinic reach another clinic\'s copies', async () => {
        const first = computer(CODE_A);
        const second = computer(CODE_B);
        await enable(first.service, CODE_A);
        await enable(second.service, CODE_B);
        await approveAll();
        await first.service.uploadFile(backupFile('first clinic'));
        await second.service.uploadFile(backupFile('second clinic'));

        expect(await restore(second.service, CODE_B)).toBe('second clinic');
        const [theirs] = await first.service.listCopies(CODE_A);
        await expect(second.service.download(CODE_B, theirs!.versionId, path.join(folder, 'stolen')))
            .rejects.toThrow('no longer stored');
        expect(fs.existsSync(path.join(folder, 'stolen'))).toBe(false);
        await expect(second.service.listCopies(NEW_CODE)).rejects.toThrow('No cloud backup was found');
    });

    it('stops uploading after a new recovery code until the cloud has it', async () => {
        const clinic = computer(CODE_A);
        await enable(clinic.service, CODE_A);
        await approveAll();
        await clinic.service.uploadFile(backupFile('old code'));

        clinic.vault.code = NEW_CODE;
        expect(clinic.service.status().needs).toBe('recovery-code');
        await expect(clinic.service.uploadFile(backupFile('new code'))).rejects.toThrow('recovery code changed');

        await clinic.service.addRecoveryCode(NEW_CODE);
        expect(clinic.service.status()).toMatchObject({ needs: null, lastError: null });
        expect(await clinic.service.uploadFile(backupFile('new code'))).toBe(true);
        expect(await restore(clinic.service, NEW_CODE)).toBe('new code');
        expect(await cloud.store.listClinics()).toHaveLength(1);
    });

    it('moves to a new computer with the recovery code and stops the old one', async () => {
        const store = keyStore();
        const old = computer(CODE_A, { store });
        await enable(old.service, CODE_A);
        await approveAll();
        await old.service.uploadFile(backupFile('from the old computer'));

        // The restored vault carries the saved state, but not the key to unwrap it.
        const next = computer(CODE_A, { saved: old.state.value });
        expect(next.service.status().needs).toBe('reconnect');
        await expect(next.service.uploadFile(backupFile('x'))).rejects.toThrow('cannot use its old upload key');
        expect(await enable(next.service, CODE_A)).toMatchObject({ status: 'active', needs: null });
        expect(await next.service.uploadFile(backupFile('from the new computer'))).toBe(true);

        await expect(old.service.uploadFile(backupFile('stale'))).rejects.toThrow('Another computer');
        expect((await old.service.refresh()).needs).toBe('replaced');
        expect(await restore(next.service, CODE_A)).toBe('from the new computer');
    });

    it('says when a request lapsed, and turning it on again sends a new one', async () => {
        const clinic = computer(CODE_A);
        await enable(clinic.service, CODE_A);
        cloud.clock.now += 8 * 24 * 60 * 60 * 1000;
        await expect(clinic.service.uploadFile(backupFile('late'))).rejects.toThrow('did not confirm this clinic in time');
        expect(await enable(clinic.service, CODE_A)).toMatchObject({ status: 'pending', lastError: null });
        await approveAll();
        expect(await clinic.service.uploadFile(backupFile('approved'))).toBe(true);
        expect(await cloud.store.listClinics()).toHaveLength(1);
    });

    it('turns off without touching what is stored', async () => {
        const clinic = computer(CODE_A);
        await enable(clinic.service, CODE_A);
        await approveAll();
        await clinic.service.uploadFile(backupFile('kept'));
        expect(clinic.service.disable()).toMatchObject({ enabled: false });
        expect(clinic.service.active()).toBe(false);
        expect(await clinic.service.uploadFile(backupFile('not sent'))).toBe(false);
        expect(await restore(clinic.service, CODE_A)).toBe('kept');
    });
});
