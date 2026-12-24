import * as crypto from 'node:crypto';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { bodySha256, ed25519PublicKey, SIGNATURE_HEADERS, verifyCanonical, type Entitlement, type Entitlements } from '@nalamdesk/cloud-shared';
import { BACKUP_LIMITS } from './limits.js';
import { stdoutLogger, type BackupLogger } from './log.js';
import { addressKey } from './address.js';
import type { BackupClinic, BackupKey, BackupStorage, BackupStore } from './ports.js';
import { backupMessages, keyId, objectKey } from './protocol.js';

export interface BackupDeps {
    store: BackupStore;
    storage: BackupStorage;
    /** Whether a new clinic may upload at once. Off: staff approve each one. */
    autoApprove: boolean;
    /** What each clinic's plan allows it to upload and keep (#403). */
    plans: Entitlements;
    logger?: BackupLogger;
    nowMs?: () => number;
}

const PUBLIC_KEY = /^[A-Za-z0-9+/]{43}=$/;
const SHA256_BASE64 = /^[A-Za-z0-9+/]{43}=$/;
const NONCE = /^[A-Za-z0-9_-]{16,64}$/;
const KEY_ID = /^[0-9a-f]{64}$/;
const UPLOAD_ID = /^[A-Za-z0-9._~+/=-]{1,1024}$/;
const DAY_MS = 24 * 60 * 60 * 1000;
// Longer than the function may run (15 seconds).
const COMPLETE_LOCK_SECONDS = 30;
const pendingMs = BACKUP_LIMITS.pendingDays * DAY_MS;
// Matches what the apps allow: a name as typed, without control characters.
const clean = (value: unknown, max: number): string =>
    typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : '';

function refuse(c: Context, status: number, code: string, extra: Record<string, unknown> = {}): Response {
    return c.json({ error: code, ...extra }, status as 400);
}

function verifyMessage(publicKey: string, message: string, signature: unknown): boolean {
    if (typeof signature !== 'string') return false;
    const bytes = Buffer.from(signature, 'base64url');
    if (bytes.length !== 64) return false;
    try {
        return crypto.verify(null, Buffer.from(message, 'utf8'), ed25519PublicKey(publicKey), bytes);
    } catch {
        return false;
    }
}

async function readJson(raw: Uint8Array): Promise<Record<string, unknown> | null> {
    try {
        const parsed = JSON.parse(Buffer.from(raw).toString('utf8'));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

interface Signed {
    key: BackupKey;
    clinic: BackupClinic;
    body: Uint8Array;
}

/**
 * The private backup API (cloud/backup/README.md). It never sees a backup's
 * contents: files go straight from the clinic to the bucket, already encrypted,
 * through a short-lived link for exactly those bytes. The clinic then asks for
 * the upload to be kept, which the service does once.
 */
export function createBackupApp(deps: BackupDeps): Hono {
    const app = new Hono();
    const log = deps.logger ?? stdoutLogger;
    const now = deps.nowMs ?? Date.now;
    const day = () => new Date(now()).toISOString().slice(0, 10);
    const hour = () => new Date(now()).toISOString().slice(0, 13);
    const week = () => Math.floor(now() / (7 * DAY_MS));
    /** A sign-up nobody approved in time. It counts for nothing from then on. */
    const lapsed = (clinic: BackupClinic) => clinic.status === 'pending' && now() - clinic.createdAt > pendingMs;
    const planFor = (clinic: BackupClinic) => {
        const member = { kind: 'backup' as const, id: clinic.backupId };
        return deps.plans.for(member).catch(() => {
            log({ route: 'upload', backupId: clinic.backupId, status: 200, code: 'plan_unavailable' });
            return deps.plans.fallback(member);
        });
    };
    // An account's space is shared by every folder it covers. Over it, only
    // new uploads stop: stored copies stay listed and downloadable.
    const overQuota = async (plan: Entitlement, adding: number) => {
        const copies = await Promise.all(plan.peers.map((backupId) => deps.storage.listCopies(objectKey(backupId))));
        return copies.flat().reduce((sum, copy) => sum + copy.bytes, adding) > plan.quotas.backupStoredBytes;
    };
    const noBackup = (plan: Entitlement) => plan.quotas.backupUploadsPerDay <= 0 || plan.quotas.backupStoredBytes <= 0;

    app.use('*', async (c, next) => {
        await next();
        c.res.headers.set('Cache-Control', 'no-store');
    });
    app.use('*', bodyLimit({ maxSize: 4096 }));

    /**
     * A request signed by a registered key, checked like every NalamDesk Cloud
     * request: header shape, clock, key, signature, then nonce.
     */
    async function signed(c: Context, role: BackupKey['role'] | 'any'): Promise<Signed | Response> {
        const id = c.req.header(SIGNATURE_HEADERS.device) ?? '';
        const timestamp = c.req.header(SIGNATURE_HEADERS.timestamp) ?? '';
        const nonce = c.req.header(SIGNATURE_HEADERS.nonce) ?? '';
        const signature = c.req.header(SIGNATURE_HEADERS.signature) ?? '';
        if (!KEY_ID.test(id) || !/^\d{1,15}$/.test(timestamp) || !NONCE.test(nonce) || !signature) return refuse(c, 401, 'unsigned');
        if (Math.abs(now() - Number(timestamp)) > BACKUP_LIMITS.clockSkewMs) return refuse(c, 401, 'clock_skew', { serverTime: now() });
        const key = await deps.store.getKey(id);
        if (!key || (role !== 'any' && key.role !== role)) return refuse(c, 401, 'unknown_key');
        const body = new Uint8Array(await c.req.arrayBuffer());
        const url = new URL(c.req.url);
        const valid = verifyCanonical(ed25519PublicKey(key.publicKey), {
            audience: 'backup', method: c.req.method, path: url.pathname, query: url.search.slice(1),
            bodySha256: bodySha256(body), timestamp, nonce, hipId: ''
        }, signature);
        if (!valid) return refuse(c, 401, 'bad_signature');
        if (!await deps.store.useNonce(id, nonce, 15 * 60)) return refuse(c, 401, 'replay');
        const clinic = await deps.store.getClinic(key.backupId);
        if (!clinic) return refuse(c, 401, 'unknown_key');
        if (lapsed(clinic)) return refuse(c, 401, 'lapsed');
        return { key, clinic, body };
    }

    const summary = (clinic: BackupClinic, asKeyId: string) => ({
        backupId: clinic.backupId,
        status: clinic.status,
        // Another computer re-attached with the recovery code and uploads now.
        replaced: clinic.uploadKeyId !== asKeyId,
        lastUploadAt: clinic.lastUploadAt ?? null,
        keepDays: BACKUP_LIMITS.keepDays
    });

    app.get('/health', (c) => c.json({ ok: true }));

    // ---- Sign up, or re-attach a computer to an existing folder ----
    app.post('/backup/enrol', async (c) => {
        const input = await readJson(new Uint8Array(await c.req.arrayBuffer()));
        const restorePublicKey = String(input?.['restorePublicKey'] ?? '');
        const uploadPublicKey = String(input?.['uploadPublicKey'] ?? '');
        const timestamp = String(input?.['timestamp'] ?? '');
        const clinicName = clean(input?.['clinicName'], 120);
        const phone = clean(input?.['phone'], 20);
        if (!input || !PUBLIC_KEY.test(restorePublicKey) || !PUBLIC_KEY.test(uploadPublicKey) || restorePublicKey === uploadPublicKey ||
            !/^\d{1,15}$/.test(timestamp) || !clinicName || !/^\+?[\d ()-]{7,20}$/.test(phone)) return refuse(c, 400, 'bad_request');
        if (Math.abs(now() - Number(timestamp)) > BACKUP_LIMITS.clockSkewMs) return refuse(c, 401, 'clock_skew', { serverTime: now() });
        const message = backupMessages.enrol({ restorePublicKey, uploadPublicKey, clinicName, phone, timestamp });
        if (!verifyMessage(restorePublicKey, message, input['restoreSignature']) ||
            !verifyMessage(uploadPublicKey, message, input['uploadSignature'])) return refuse(c, 401, 'bad_signature');

        // CloudFront's viewer function sets this; the client cannot.
        const ipKey = crypto.createHash('sha256').update(addressKey(c.req.header('x-nd-viewer-ip'))).digest('hex').slice(0, 32);
        if (await deps.store.count(`enrol#${ipKey}#${hour()}`, 2 * 3600) > BACKUP_LIMITS.enrolPerIpPerHour ||
            await deps.store.count(`enrol#${ipKey}#${day()}`, 2 * 86400) > BACKUP_LIMITS.enrolPerIpPerDay) {
            return refuse(c, 429, 'rate_limited');
        }

        // Holding the recovery code proves this is the same clinic.
        const known = await deps.store.getKey(keyId(restorePublicKey));
        if (known && known.role !== 'restore') return refuse(c, 409, 'key_in_use');
        const existing = known ? await deps.store.getClinic(known.backupId) : null;
        if (existing && !lapsed(existing)) {
            if (existing.status === 'revoked') return refuse(c, 403, 'revoked');
            const replacement: BackupKey = {
                keyId: keyId(uploadPublicKey), backupId: existing.backupId, role: 'upload', publicKey: uploadPublicKey, createdAt: now(),
                ...(existing.status === 'pending' ? { expiresAt: existing.createdAt + pendingMs } : {})
            };
            if (!await deps.store.setUploadKey(existing.backupId, replacement)) return refuse(c, 409, 'key_in_use');
            log({ route: 'enrol', backupId: existing.backupId, status: 200, code: 'reattached' });
            return c.json(summary({ ...existing, uploadKeyId: replacement.keyId }, replacement.keyId));
        }

        // A new folder, or a lapsed request asked for again.
        if (await deps.store.count(`new#${ipKey}#${week()}`, 14 * 86400) > BACKUP_LIMITS.newClinicsPerIpPerWeek) {
            return refuse(c, 429, 'rate_limited');
        }
        const live = (await deps.store.listClinics()).filter((clinic) => clinic.status !== 'revoked' && !lapsed(clinic));
        if (live.length >= BACKUP_LIMITS.maxClinics ||
            (!deps.autoApprove && live.filter((clinic) => clinic.status === 'pending').length >= BACKUP_LIMITS.maxPending)) {
            log({ route: 'enrol', status: 503, code: 'full' });
            return refuse(c, 503, 'full');
        }
        const backupId = known?.backupId ?? crypto.randomBytes(16).toString('hex');
        const clinic: BackupClinic = {
            backupId, status: deps.autoApprove ? 'active' : 'pending', clinicName, phone,
            createdAt: now(), uploadKeyId: keyId(uploadPublicKey), restoreKeys: 1
        };
        const expires = clinic.status === 'pending' ? { expiresAt: clinic.createdAt + pendingMs } : {};
        const created = await deps.store.createClinic(clinic, [
            { keyId: keyId(restorePublicKey), backupId, role: 'restore', publicKey: restorePublicKey, createdAt: now(), ...expires },
            { keyId: keyId(uploadPublicKey), backupId, role: 'upload', publicKey: uploadPublicKey, createdAt: now(), ...expires }
        ]);
        if (!created) return refuse(c, 409, 'key_in_use');
        log({ route: 'enrol', backupId, status: 201 });
        return c.json(summary(clinic, clinic.uploadKeyId), 201);
    });

    app.get('/backup/status', async (c) => {
        const request = await signed(c, 'any');
        if (request instanceof Response) return request;
        return c.json(summary(request.clinic, request.key.role === 'upload' ? request.key.keyId : request.clinic.uploadKeyId));
    });

    // ---- Upload (the computer's own key) ----
    async function uploader(c: Context): Promise<Signed | Response> {
        const request = await signed(c, 'upload');
        if (request instanceof Response) return request;
        const { key, clinic } = request;
        if (clinic.status !== 'active') return refuse(c, 403, clinic.status === 'pending' ? 'pending' : 'revoked');
        if (clinic.uploadKeyId !== key.keyId) return refuse(c, 403, 'replaced');
        return request;
    }

    app.post('/backup/uploads', async (c) => {
        const request = await uploader(c);
        if (request instanceof Response) return request;
        const { clinic } = request;
        const input = await readJson(request.body);
        const size = Number(input?.['size']);
        const sha256 = String(input?.['sha256'] ?? '');
        if (!Number.isSafeInteger(size) || size < 1 || !SHA256_BASE64.test(sha256)) return refuse(c, 400, 'bad_request');
        if (size > BACKUP_LIMITS.maxUploadBytes) return refuse(c, 413, 'too_large', { maxBytes: BACKUP_LIMITS.maxUploadBytes });
        const plan = await planFor(clinic);
        if (noBackup(plan)) return refuse(c, 402, 'plan_required');
        if (await overQuota(plan, size)) return refuse(c, 413, 'storage_full');
        // An account's daily uploads are counted per folder and added up.
        const [mine, ...others] = await Promise.all([
            deps.store.count(`up#${clinic.backupId}#${day()}`, 2 * 86400),
            ...plan.peers.filter((backupId) => backupId !== clinic.backupId).map((backupId) => deps.store.counted(`up#${backupId}#${day()}`))
        ]);
        if (others.reduce((sum, used) => sum + used, mine!) > plan.quotas.backupUploadsPerDay) {
            return refuse(c, 429, 'daily_limit');
        }
        const upload = await deps.storage.startUpload(objectKey(clinic.backupId), size, sha256, BACKUP_LIMITS.uploadUrlSeconds);
        log({ route: 'upload', backupId: clinic.backupId, status: 200 });
        return c.json(upload);
    });

    // The clinic has sent the bytes; keep them as one copy.
    app.post('/backup/uploads/complete', async (c) => {
        const request = await uploader(c);
        if (request instanceof Response) return request;
        const { clinic } = request;
        const uploadId = String((await readJson(request.body))?.['uploadId'] ?? '');
        if (!UPLOAD_ID.test(uploadId)) return refuse(c, 400, 'bad_request');
        // The key is this clinic's own, so another clinic's upload ID finds nothing.
        const part = await deps.storage.uploadedPart(objectKey(clinic.backupId), uploadId);
        if (!part) return refuse(c, 404, 'no_such_upload');
        // Uploads started before the space filled up are counted again here.
        const plan = await planFor(clinic);
        if (noBackup(plan)) return refuse(c, 402, 'plan_required');
        // One upload at a time is added to an account, so two cannot both fit
        // into the last of its space.
        if (!await deps.store.lock(plan.scope, COMPLETE_LOCK_SECONDS)) return refuse(c, 503, 'busy');
        try {
            if (await overQuota(plan, part.bytes)) return refuse(c, 413, 'storage_full');
            const once = crypto.createHash('sha256').update(uploadId).digest('hex');
            if (!await deps.store.useNonce(`done#${clinic.backupId}`, once, 2 * 86400)) return refuse(c, 404, 'no_such_upload');
            await deps.storage.completeUpload(objectKey(clinic.backupId), uploadId, part);
            await deps.store.recordUpload(clinic.backupId, now(), part.bytes);
            log({ route: 'complete', backupId: clinic.backupId, status: 200 });
            return c.json({ ok: true, bytes: part.bytes });
        } finally {
            // Left to lapse if this fails; the upload itself already succeeded or not.
            await deps.store.unlock(plan.scope).catch(() => undefined);
        }
    });

    // ---- A new recovery code for the same folder ----
    app.post('/backup/recovery-codes', async (c) => {
        const request = await signed(c, 'upload');
        if (request instanceof Response) return request;
        const { key, clinic } = request;
        if (clinic.status === 'revoked') return refuse(c, 403, 'revoked');
        if (clinic.uploadKeyId !== key.keyId) return refuse(c, 403, 'replaced');
        const input = await readJson(request.body);
        const restorePublicKey = String(input?.['restorePublicKey'] ?? '');
        const timestamp = String(input?.['timestamp'] ?? '');
        if (!PUBLIC_KEY.test(restorePublicKey) || !verifyMessage(restorePublicKey,
            backupMessages.addCode({ backupId: clinic.backupId, restorePublicKey, timestamp }), input?.['restoreSignature'])) {
            return refuse(c, 400, 'bad_request');
        }
        const added = await deps.store.addRestoreKey({
            keyId: keyId(restorePublicKey), backupId: clinic.backupId, role: 'restore', publicKey: restorePublicKey, createdAt: now(),
            ...(clinic.status === 'pending' ? { expiresAt: clinic.createdAt + pendingMs } : {})
        }, BACKUP_LIMITS.maxRestoreKeys);
        if (!added) return refuse(c, 409, 'code_not_added');
        log({ route: 'code', backupId: clinic.backupId, status: 200 });
        return c.json({ ok: true });
    });

    // ---- Restore (the key derived from the recovery code) ----
    app.get('/backup/copies', async (c) => {
        const request = await signed(c, 'restore');
        if (request instanceof Response) return request;
        const { clinic } = request;
        if (clinic.status === 'revoked') return refuse(c, 403, 'revoked');
        const copies = await deps.storage.listCopies(objectKey(clinic.backupId));
        log({ route: 'copies', backupId: clinic.backupId, status: 200 });
        return c.json({ backupId: clinic.backupId, copies });
    });

    app.post('/backup/copies/download', async (c) => {
        const request = await signed(c, 'restore');
        if (request instanceof Response) return request;
        const { clinic } = request;
        if (clinic.status === 'revoked') return refuse(c, 403, 'revoked');
        const versionId = (await readJson(request.body))?.['versionId'];
        const copies = await deps.storage.listCopies(objectKey(clinic.backupId));
        const copy = copies.find((entry) => entry.versionId === versionId);
        if (!copy) return refuse(c, 404, 'no_such_copy');
        if (await deps.store.count(`down#${clinic.backupId}#${day()}`, 2 * 86400) > BACKUP_LIMITS.downloadsPerDay) {
            return refuse(c, 429, 'daily_limit');
        }
        const url = await deps.storage.presignGet(objectKey(clinic.backupId), copy.versionId, BACKUP_LIMITS.downloadUrlSeconds);
        log({ route: 'download', backupId: clinic.backupId, status: 200 });
        return c.json({ url, bytes: copy.bytes });
    });

    return app;
}
