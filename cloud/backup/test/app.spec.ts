import { describe, expect, it } from 'vitest';
import { PLANS } from '@nalamdesk/cloud-shared';
import { BACKUP_LIMITS } from '../src/limits.js';
import { backupMessages, objectKey } from '../src/protocol.js';
import { keyPair, setup } from './helpers.js';

const file = (text: string) => new TextEncoder().encode(text);
const DAY = 24 * 60 * 60 * 1000;

describe('sign-up and approval', () => {
    it('waits for staff to approve a new clinic before it can upload', async () => {
        const cloud = setup();
        const [restore, upload] = [keyPair(), keyPair()];
        const joined = await cloud.enrol(restore, upload);
        expect(joined.status).toBe(201);
        expect(joined.body).toMatchObject({ status: 'pending', replaced: false });
        expect((await cloud.upload(upload, file('v1'))).body).toEqual({ error: 'pending' });
        await cloud.approve(restore);
        expect((await cloud.call(upload, 'GET', '/backup/status')).body.status).toBe('active');
        expect((await cloud.upload(upload, file('v1'))).status).toBe(200);
    });

    it('lets a clinic upload at once when approval is switched off', async () => {
        const cloud = setup({ autoApprove: true });
        const upload = keyPair();
        expect((await cloud.enrol(keyPair(), upload)).body.status).toBe('active');
        expect((await cloud.upload(upload, file('v1'))).status).toBe(200);
    });

    it('refuses a sign-up that does not prove both keys, or has no name or phone', async () => {
        const cloud = setup();
        expect((await cloud.enrol(keyPair(), keyPair(), { signWith: keyPair() })).body).toEqual({ error: 'bad_signature' });
        expect((await cloud.enrol(keyPair(), keyPair(), { clinicName: '  ' })).status).toBe(400);
        expect((await cloud.enrol(keyPair(), keyPair(), { phone: 'call me' })).status).toBe(400);
        expect(cloud.store.clinics.size).toBe(0);
    });

    it('limits sign-ups from one address', async () => {
        const cloud = setup();
        for (let i = 0; i < BACKUP_LIMITS.newClinicsPerIpPerWeek; i++) expect((await cloud.enrol(keyPair(), keyPair())).status).toBe(201);
        expect((await cloud.enrol(keyPair(), keyPair())).body).toEqual({ error: 'rate_limited' });
        expect(cloud.store.clinics.size).toBe(BACKUP_LIMITS.newClinicsPerIpPerWeek);
        cloud.clock.now += 7 * DAY;
        expect((await cloud.enrol(keyPair(), keyPair())).status).toBe(201);
    });

    it('counts a whole IPv6 /64 as one address', async () => {
        const cloud = setup();
        for (let i = 0; i < BACKUP_LIMITS.newClinicsPerIpPerWeek; i++) {
            expect((await cloud.enrol(keyPair(), keyPair(), { ip: `2001:db8:1:2::${i + 1}` })).status).toBe(201);
        }
        expect((await cloud.enrol(keyPair(), keyPair(), { ip: '2001:0DB8:0001:0002:ffff:ffff:ffff:ffff' })).body).toEqual({ error: 'rate_limited' });
        expect((await cloud.enrol(keyPair(), keyPair(), { ip: '2001:db8:1:3::1' })).status).toBe(201);
    });

    it('does not count moving to a new computer as a new sign-up', async () => {
        const cloud = setup();
        const restore = keyPair();
        await cloud.enrol(restore, keyPair());
        for (let i = 1; i < BACKUP_LIMITS.newClinicsPerIpPerWeek; i++) await cloud.enrol(keyPair(), keyPair());
        expect((await cloud.enrol(restore, keyPair())).status).toBe(200);
    });

    it('frees the waiting list when nobody approves a flood of sign-ups', async () => {
        const cloud = setup();
        for (let i = 0; i < BACKUP_LIMITS.maxPending; i++) {
            expect((await cloud.enrol(keyPair(), keyPair(), { ip: `10.1.${i}.1` })).status).toBe(201);
        }
        const real = { restore: keyPair(), upload: keyPair() };
        expect((await cloud.enrol(real.restore, real.upload)).body).toEqual({ error: 'full' });
        cloud.clock.now += BACKUP_LIMITS.pendingDays * DAY + 1;
        expect((await cloud.enrol(real.restore, real.upload)).status).toBe(201);
    });

    it('frees a place at once when staff revoke a fake sign-up', async () => {
        const cloud = setup();
        for (let i = 0; i < BACKUP_LIMITS.maxPending; i++) await cloud.enrol(keyPair(), keyPair(), { ip: `10.1.${i}.1` });
        const [fake] = await cloud.store.listClinics();
        await cloud.store.setStatus(fake!.backupId, 'revoked', cloud.clock.now);
        expect((await cloud.enrol(keyPair(), keyPair())).status).toBe(201);
    });

    it('lapses a request after a week, and lets the same clinic ask again', async () => {
        const cloud = setup();
        const [restore, upload] = [keyPair(), keyPair()];
        const { backupId } = (await cloud.enrol(restore, upload)).body;
        cloud.clock.now += BACKUP_LIMITS.pendingDays * DAY + 1;
        expect((await cloud.call(upload, 'GET', '/backup/status')).body).toEqual({ error: 'lapsed' });
        const again = await cloud.enrol(restore, upload);
        expect(again.status).toBe(201);
        expect(again.body).toMatchObject({ backupId, status: 'pending' });
        expect(cloud.store.clinics.size).toBe(1);
        expect((await cloud.call(upload, 'GET', '/backup/status')).body.status).toBe('pending');
    });

    it('never lapses an approved clinic, or keeps an expiry on its keys', async () => {
        const cloud = setup();
        const [restore, upload] = [keyPair(), keyPair()];
        await cloud.enrol(restore, upload);
        expect((await cloud.store.getKey(upload.keyId))!.expiresAt).toBeDefined();
        await cloud.approve(restore);
        for (const key of [restore, upload]) expect((await cloud.store.getKey(key.keyId))!.expiresAt).toBeUndefined();
        cloud.clock.now += 365 * DAY;
        expect((await cloud.upload(upload, file('a year on'))).status).toBe(200);
    });
});

describe('copies', () => {
    it('keeps every upload and returns it only to the recovery code', async () => {
        const cloud = setup({ autoApprove: true });
        const [restore, upload] = [keyPair(), keyPair()];
        const { backupId } = (await cloud.enrol(restore, upload)).body;
        await cloud.upload(upload, file('monday'));
        await cloud.upload(upload, file('tuesday'));
        const listed = await cloud.call(restore, 'GET', '/backup/copies');
        expect(listed.body.copies.map((c: any) => c.bytes)).toEqual([7, 6]);
        const link = await cloud.call(restore, 'POST', '/backup/copies/download', { versionId: listed.body.copies[1].versionId });
        const got = await cloud.storage.handle('GET', link.body.url, new Uint8Array());
        expect(new TextDecoder().decode(got.body)).toBe('monday');
        expect([...cloud.storage.objects.keys()]).toEqual([objectKey(backupId)]);
    });

    it('stops at the daily number of uploads', async () => {
        const cloud = setup({ autoApprove: true });
        const upload = keyPair();
        await cloud.enrol(keyPair(), upload);
        for (let i = 0; i < PLANS.legacy.backupUploadsPerDay; i++) expect((await cloud.upload(upload, file(`v${i}`))).status).toBe(200);
        expect((await cloud.upload(upload, file('one more'))).body).toEqual({ error: 'daily_limit' });
    });
});

describe('an approved clinic trying to store more than it asked to', () => {
    async function clinic() {
        const cloud = setup({ autoApprove: true });
        const [restore, upload] = [keyPair(), keyPair()];
        const { backupId } = (await cloud.enrol(restore, upload)).body;
        const stored = () => cloud.storage.objects.get(objectKey(backupId)) ?? [];
        /** Makes the listed copies look this big, without the memory. */
        const pretendStored = (bytes: number) =>
            cloud.storage.objects.set(objectKey(backupId), [{ versionId: 'old', data: { length: bytes } as Uint8Array, uploadedAt: 0 }]);
        return { cloud, restore, upload, backupId, stored, pretendStored };
    }

    it('cannot use a link for other bytes, or more of them', async () => {
        const { cloud, upload, stored } = await clinic();
        const link = await cloud.startUpload(upload, file('abc'));
        expect((await cloud.storage.handle('PUT', link.body.url, file('abd'))).status).toBe(400);
        expect((await cloud.storage.handle('PUT', link.body.url, file('abc and much more'))).status).toBe(400);
        expect((await cloud.complete(upload, link.body.uploadId)).body).toEqual({ error: 'no_such_upload' });
        expect(stored()).toEqual([]);
        const big = await cloud.startUpload(upload, file('x'), BACKUP_LIMITS.maxUploadBytes + 1);
        expect(big.body.error).toBe('too_large');
    });

    it('keeps one copy however often the link is used', async () => {
        const { cloud, upload, stored } = await clinic();
        const data = file('one backup');
        const link = await cloud.startUpload(upload, data);
        for (let i = 0; i < 100; i++) expect((await cloud.storage.handle('PUT', link.body.url, data)).status).toBe(200);
        expect(stored()).toHaveLength(0);
        expect((await cloud.complete(upload, link.body.uploadId)).status).toBe(200);
        expect(stored()).toHaveLength(1);
        // The finished upload takes nothing more.
        expect((await cloud.storage.handle('PUT', link.body.url, data)).status).toBe(404);
        expect((await cloud.complete(upload, link.body.uploadId)).body).toEqual({ error: 'no_such_upload' });
        expect(stored()).toHaveLength(1);
    });

    it('keeps one copy when the same upload is completed many times at once', async () => {
        const { cloud, upload, stored } = await clinic();
        const data = file('one backup');
        const link = await cloud.startUpload(upload, data);
        await cloud.storage.handle('PUT', link.body.url, data);
        const results = await Promise.all(Array.from({ length: 20 }, () => cloud.complete(upload, link.body.uploadId)));
        expect(results.filter((result) => result.status === 200)).toHaveLength(1);
        expect(stored()).toHaveLength(1);
    });

    it('cannot go past its storage space, even with links asked for in advance', async () => {
        const { cloud, upload, stored, pretendStored } = await clinic();
        const data = file('0123456789');
        const early = await cloud.startUpload(upload, data);
        await cloud.storage.handle('PUT', early.body.url, data);
        pretendStored(PLANS.legacy.backupStoredBytes - 5);
        expect((await cloud.startUpload(upload, data)).body).toEqual({ error: 'storage_full' });
        expect((await cloud.complete(upload, early.body.uploadId)).body).toEqual({ error: 'storage_full' });
        expect(stored()).toHaveLength(1);
        expect((await cloud.upload(upload, file('fits'))).status).toBe(200);
    });

    it('cannot complete another clinic\'s upload, or one after being revoked or replaced', async () => {
        const { cloud, restore, upload, backupId, stored } = await clinic();
        const data = file('one backup');
        const link = await cloud.startUpload(upload, data);
        await cloud.storage.handle('PUT', link.body.url, data);
        const other = keyPair();
        await cloud.enrol(keyPair(), other, { ip: '10.0.0.2' });
        expect((await cloud.complete(other, link.body.uploadId)).body).toEqual({ error: 'no_such_upload' });
        expect((await cloud.complete(restore, link.body.uploadId)).body).toEqual({ error: 'unknown_key' });
        await cloud.enrol(restore, keyPair(), { ip: '10.0.0.3' });
        expect((await cloud.complete(upload, link.body.uploadId)).body).toEqual({ error: 'replaced' });
        await cloud.store.setStatus(backupId, 'revoked', cloud.clock.now);
        expect((await cloud.complete(upload, link.body.uploadId)).body).toEqual({ error: 'revoked' });
        expect(stored()).toHaveLength(0);
    });
});

describe('one clinic cannot reach another', () => {
    async function two() {
        const cloud = setup({ autoApprove: true });
        const a = { restore: keyPair(), upload: keyPair() };
        const b = { restore: keyPair(), upload: keyPair() };
        await cloud.enrol(a.restore, a.upload);
        await cloud.enrol(b.restore, b.upload, { ip: '10.0.0.2' });
        await cloud.upload(a.upload, file('records of clinic A'));
        return { cloud, a, b };
    }

    it('lists only its own copies and cannot download by guessing a version', async () => {
        const { cloud, a, b } = await two();
        expect((await cloud.call(b.restore, 'GET', '/backup/copies')).body.copies).toEqual([]);
        const theirs = (await cloud.call(a.restore, 'GET', '/backup/copies')).body.copies[0].versionId;
        expect((await cloud.call(b.restore, 'POST', '/backup/copies/download', { versionId: theirs })).body).toEqual({ error: 'no_such_copy' });
    });

    it('keeps upload keys and restore keys to their own jobs', async () => {
        const { cloud, a } = await two();
        // The computer's key can add copies but not read them; the code's key the reverse.
        expect((await cloud.call(a.upload, 'GET', '/backup/copies')).body).toEqual({ error: 'unknown_key' });
        expect((await cloud.call(a.restore, 'POST', '/backup/uploads', { size: 1, sha256: Buffer.alloc(32).toString('base64') })).body)
            .toEqual({ error: 'unknown_key' });
    });

    it('refuses a forged, altered, replayed or stale request', async () => {
        const { cloud, a, b } = await two();
        const forged = await cloud.call(b.restore, 'GET', '/backup/copies', undefined, (h) => { h['x-nd-device'] = a.restore.keyId; });
        expect(forged.body).toEqual({ error: 'bad_signature' });
        const first = await cloud.call(a.restore, 'GET', '/backup/copies');
        const replay = await cloud.app.request(`${cloud.BASE}/backup/copies`, { headers: first.headers });
        expect(await replay.json()).toEqual({ error: 'replay' });
        const stale = await cloud.call(a.restore, 'GET', '/backup/copies', undefined, (h) => { h['x-nd-timestamp'] = '1'; });
        expect(stale.body).toMatchObject({ error: 'clock_skew' });
        expect((await cloud.call(keyPair(), 'GET', '/backup/copies')).body).toEqual({ error: 'unknown_key' });
    });

    it('cannot take over a folder by registering another clinic\'s key', async () => {
        const { cloud, a, b } = await two();
        // B signs up again presenting A's upload key as its own restore key.
        expect((await cloud.enrol(a.upload, b.upload, { ip: '10.0.0.3' })).body).toEqual({ error: 'key_in_use' });
        const stolen = { backupId: (await cloud.store.getKey(b.upload.keyId))!.backupId, restorePublicKey: a.restore.publicKey, timestamp: String(cloud.clock.now) };
        const res = await cloud.call(b.upload, 'POST', '/backup/recovery-codes', {
            restorePublicKey: a.restore.publicKey, timestamp: stolen.timestamp, restoreSignature: cloud.sign(backupMessages.addCode(stolen), a.restore)
        });
        expect(res.body).toEqual({ error: 'code_not_added' });
    });
});

describe('a new computer or a new recovery code', () => {
    it('re-attaches with the recovery code and stops the old computer uploading', async () => {
        const cloud = setup();
        const [restore, oldPc, newPc] = [keyPair(), keyPair(), keyPair()];
        await cloud.enrol(restore, oldPc);
        await cloud.approve(restore);
        await cloud.upload(oldPc, file('from the old computer'));
        const again = await cloud.enrol(restore, newPc, { ip: '10.0.0.9' });
        expect(again.body).toMatchObject({ status: 'active', replaced: false });
        expect((await cloud.upload(oldPc, file('late copy'))).body).toEqual({ error: 'replaced' });
        expect((await cloud.call(oldPc, 'GET', '/backup/status')).body.replaced).toBe(true);
        expect((await cloud.upload(newPc, file('from the new computer'))).status).toBe(200);
        expect((await cloud.call(restore, 'GET', '/backup/copies')).body.copies).toHaveLength(2);
    });

    it('adds a new recovery code to the same folder, keeping the old one for old copies', async () => {
        const cloud = setup({ autoApprove: true });
        const [oldCode, newCode, upload] = [keyPair(), keyPair(), keyPair()];
        const { backupId } = (await cloud.enrol(oldCode, upload)).body;
        const message = { backupId, restorePublicKey: newCode.publicKey, timestamp: String(cloud.clock.now) };
        const added = await cloud.call(upload, 'POST', '/backup/recovery-codes', {
            restorePublicKey: newCode.publicKey, timestamp: message.timestamp, restoreSignature: cloud.sign(backupMessages.addCode(message), newCode)
        });
        expect(added.body).toEqual({ ok: true });
        await cloud.upload(upload, file('v1'));
        expect((await cloud.call(newCode, 'GET', '/backup/copies')).body.copies).toHaveLength(1);
        expect((await cloud.call(oldCode, 'GET', '/backup/copies')).body.copies).toHaveLength(1);
    });

    it('stops everything for a revoked clinic', async () => {
        const cloud = setup({ autoApprove: true });
        const [restore, upload] = [keyPair(), keyPair()];
        const { backupId } = (await cloud.enrol(restore, upload)).body;
        await cloud.store.setStatus(backupId, 'revoked', cloud.clock.now);
        expect((await cloud.upload(upload, file('v1'))).body).toEqual({ error: 'revoked' });
        expect((await cloud.call(restore, 'GET', '/backup/copies')).body).toEqual({ error: 'revoked' });
        expect((await cloud.enrol(restore, keyPair(), { ip: '10.0.0.5' })).body).toEqual({ error: 'revoked' });
    });
});
