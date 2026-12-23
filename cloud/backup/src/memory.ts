import type { BackupClinic, BackupKey, BackupStorage, BackupStore, ClinicStatus, PresignedRequest, StoredCopy } from './ports.js';

// In-memory adapters: tests and local runs of the API.

export class MemoryBackupStore implements BackupStore {
    readonly clinics = new Map<string, BackupClinic>();
    readonly keys = new Map<string, BackupKey>();
    private readonly nonces = new Set<string>();
    private readonly counters = new Map<string, number>();

    async getKey(keyId: string) { return this.keys.get(keyId) ?? null; }
    async getClinic(backupId: string) { const clinic = this.clinics.get(backupId); return clinic ? { ...clinic } : null; }
    async createClinic(clinic: BackupClinic, keys: BackupKey[]) {
        if (keys.some((key) => this.keys.has(key.keyId))) return false;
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
    async count(bucket: string) {
        const next = (this.counters.get(bucket) ?? 0) + 1;
        this.counters.set(bucket, next);
        return next;
    }
}

/** Keeps versions in memory. Links point at `baseUrl`, which `handle` serves. */
export class MemoryBackupStorage implements BackupStorage {
    readonly objects = new Map<string, { versionId: string; data: Uint8Array; uploadedAt: number }[]>();
    private readonly grants = new Map<string, { method: 'PUT' | 'GET'; key: string; versionId?: string; size?: number; sha256?: string }>();
    private sequence = 0;

    constructor(private readonly baseUrl: string) {}

    async presignPut(key: string, size: number, sha256Base64: string): Promise<PresignedRequest> {
        const token = `put-${++this.sequence}`;
        this.grants.set(token, { method: 'PUT', key, size, sha256: sha256Base64 });
        return { url: `${this.baseUrl}/storage/${token}`, headers: { 'x-amz-checksum-sha256': sha256Base64 } };
    }
    async listCopies(key: string): Promise<StoredCopy[]> {
        return (this.objects.get(key) ?? []).map((v) => ({ versionId: v.versionId, bytes: v.data.length, uploadedAt: v.uploadedAt })).reverse();
    }
    async presignGet(key: string, versionId: string) {
        const token = `get-${++this.sequence}`;
        this.grants.set(token, { method: 'GET', key, versionId });
        return `${this.baseUrl}/storage/${token}`;
    }

    /** What S3 would do with a link from above. */
    async handle(method: string, url: string, body: Uint8Array): Promise<{ status: number; body?: Uint8Array }> {
        const grant = this.grants.get(url.split('/storage/')[1] ?? '');
        if (!grant || grant.method !== method) return { status: 403 };
        const versions = this.objects.get(grant.key) ?? [];
        if (grant.method === 'GET') {
            const found = versions.find((v) => v.versionId === grant.versionId);
            return found ? { status: 200, body: found.data } : { status: 404 };
        }
        const { createHash } = await import('node:crypto');
        if (body.length !== grant.size || createHash('sha256').update(body).digest('base64') !== grant.sha256) return { status: 400 };
        versions.push({ versionId: `v${++this.sequence}`, data: body, uploadedAt: Date.now() });
        this.objects.set(grant.key, versions);
        return { status: 200 };
    }
}
