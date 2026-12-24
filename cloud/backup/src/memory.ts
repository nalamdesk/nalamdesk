import type { BackupClinic, BackupKey, BackupStorage, BackupStore, ClinicStatus, PendingUpload, StoredCopy, UploadedPart } from './ports.js';

// In-memory adapters: tests and local runs of the API.

export class MemoryBackupStore implements BackupStore {
    readonly clinics = new Map<string, BackupClinic>();
    readonly keys = new Map<string, BackupKey>();
    private readonly nonces = new Set<string>();
    private readonly counters = new Map<string, number>();
    private readonly locks = new Set<string>();

    async getKey(keyId: string) { return this.keys.get(keyId) ?? null; }
    async getClinic(backupId: string) { const clinic = this.clinics.get(backupId); return clinic ? { ...clinic } : null; }
    async createClinic(clinic: BackupClinic, keys: BackupKey[]) {
        const replaced = this.clinics.get(clinic.backupId);
        if (replaced && replaced.status !== 'pending') return false;
        if (keys.some((key) => (this.keys.get(key.keyId)?.backupId ?? clinic.backupId) !== clinic.backupId)) return false;
        this.clinics.set(clinic.backupId, { ...clinic });
        for (const key of keys) this.keys.set(key.keyId, key);
        return true;
    }
    async setUploadKey(backupId: string, key: BackupKey) {
        const existing = this.keys.get(key.keyId);
        if (existing && (existing.backupId !== backupId || existing.role !== 'upload')) return false;
        this.keys.set(key.keyId, key);
        this.clinics.get(backupId)!.uploadKeyId = key.keyId;
        return true;
    }
    async addRestoreKey(key: BackupKey, max: number) {
        const existing = this.keys.get(key.keyId);
        if (existing) return existing.backupId === key.backupId && existing.role === 'restore';
        const clinic = this.clinics.get(key.backupId)!;
        if (clinic.restoreKeys >= max) return false;
        clinic.restoreKeys += 1;
        this.keys.set(key.keyId, key);
        return true;
    }
    async setStatus(backupId: string, status: ClinicStatus, at: number) {
        const clinic = this.clinics.get(backupId);
        if (!clinic) return false;
        Object.assign(clinic, { status, decidedAt: at });
        if (status === 'active') {
            for (const key of this.keys.values()) if (key.backupId === backupId) delete key.expiresAt;
        }
        return true;
    }
    async recordUpload(backupId: string, at: number, bytes: number) {
        Object.assign(this.clinics.get(backupId)!, { lastUploadAt: at, lastUploadBytes: bytes });
    }
    async listClinics() { return [...this.clinics.values()].map((clinic) => ({ ...clinic })); }
    async useNonce(keyId: string, nonce: string) {
        const id = `${keyId}#${nonce}`;
        if (this.nonces.has(id)) return false;
        this.nonces.add(id);
        return true;
    }
    async counted(bucket: string) { return this.counters.get(bucket) ?? 0; }
    async lock(name: string, _ttlSeconds: number) {
        if (this.locks.has(name)) return false;
        this.locks.add(name);
        return true;
    }
    async unlock(name: string) { this.locks.delete(name); }
    async count(bucket: string) {
        const next = (this.counters.get(bucket) ?? 0) + 1;
        this.counters.set(bucket, next);
        return next;
    }
}

/** Keeps versions in memory. Links point at `baseUrl`, which `handle` serves. */
export class MemoryBackupStorage implements BackupStorage {
    readonly objects = new Map<string, { versionId: string; data: Uint8Array; uploadedAt: number }[]>();
    /** Multipart uploads still open, as S3 keeps them: one slot per part. */
    readonly uploads = new Map<string, { key: string; size: number; sha256: string; data?: Uint8Array }>();
    private readonly downloads = new Map<string, { key: string; versionId: string }>();
    private sequence = 0;

    constructor(private readonly baseUrl: string) {}

    async startUpload(key: string, size: number, sha256Base64: string): Promise<PendingUpload> {
        const uploadId = `upload-${++this.sequence}`;
        this.uploads.set(uploadId, { key, size, sha256: sha256Base64 });
        return { uploadId, url: `${this.baseUrl}/storage/${uploadId}`, headers: { 'x-amz-checksum-sha256': sha256Base64 } };
    }
    async uploadedPart(key: string, uploadId: string): Promise<UploadedPart | null> {
        const upload = this.uploads.get(uploadId);
        return upload?.key === key && upload.data ? { etag: `etag-${uploadId}`, sha256: upload.sha256, bytes: upload.data.length } : null;
    }
    async completeUpload(key: string, uploadId: string) {
        const upload = this.uploads.get(uploadId);
        if (upload?.key !== key || !upload.data) throw new Error('NoSuchUpload');
        this.uploads.delete(uploadId);
        const versions = this.objects.get(key) ?? [];
        versions.push({ versionId: `v${++this.sequence}`, data: upload.data, uploadedAt: Date.now() });
        this.objects.set(key, versions);
    }
    async listCopies(key: string): Promise<StoredCopy[]> {
        return (this.objects.get(key) ?? []).map((v) => ({ versionId: v.versionId, bytes: v.data.length, uploadedAt: v.uploadedAt })).reverse();
    }
    async presignGet(key: string, versionId: string) {
        const token = `get-${++this.sequence}`;
        this.downloads.set(token, { key, versionId });
        return `${this.baseUrl}/storage/${token}`;
    }

    /** What S3 would do with a link from above. */
    async handle(method: string, url: string, body: Uint8Array): Promise<{ status: number; body?: Uint8Array }> {
        const token = url.split('/storage/')[1] ?? '';
        if (method === 'GET') {
            const grant = this.downloads.get(token);
            if (!grant) return { status: 403 };
            const found = this.objects.get(grant.key)?.find((v) => v.versionId === grant.versionId);
            return found ? { status: 200, body: found.data } : { status: 404 };
        }
        if (method !== 'PUT' || !token.startsWith('upload-')) return { status: 403 };
        const upload = this.uploads.get(token);
        if (!upload) return { status: 404 };
        const { createHash } = await import('node:crypto');
        if (body.length !== upload.size || createHash('sha256').update(body).digest('base64') !== upload.sha256) return { status: 400 };
        // Sending a part again replaces it.
        upload.data = body;
        return { status: 200 };
    }
}
