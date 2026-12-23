// What the backup API needs from storage and its table. The Dynamo and S3
// adapters implement these on AWS; memory.ts implements them for tests.

export type ClinicStatus = 'pending' | 'active' | 'revoked';

export interface BackupClinic {
    /** Random; names the clinic's folder in the bucket. Never anything about the clinic. */
    backupId: string;
    status: ClinicStatus;
    /** Who asked, so staff can tell which clinic to approve. */
    clinicName: string;
    phone: string;
    createdAt: number;
    decidedAt?: number;
    /** The one computer or server that may upload. A later re-attach replaces it. */
    uploadKeyId: string;
    /** Recovery codes registered for this folder (old ones keep working for old copies). */
    restoreKeys: number;
    lastUploadAt?: number;
    lastUploadBytes?: number;
}

/**
 * A public key and what it may do. `upload` keys belong to one computer and can
 * only add copies. `restore` keys are derived from the recovery code and can only
 * list and download. The service never holds a private key or a recovery code.
 */
export interface BackupKey {
    keyId: string;
    backupId: string;
    role: 'upload' | 'restore';
    publicKey: string;
    createdAt: number;
}

export interface BackupStore {
    getKey(keyId: string): Promise<BackupKey | null>;
    getClinic(backupId: string): Promise<BackupClinic | null>;
    /** Writes a new clinic with its two keys. False if either key is already registered. */
    createClinic(clinic: BackupClinic, keys: BackupKey[]): Promise<boolean>;
    /** Makes `key` the clinic's upload key. False if that key belongs to another clinic. */
    setUploadKey(backupId: string, key: BackupKey): Promise<boolean>;
    /** Registers one more recovery code. False if the key is another clinic's or `max` is reached. */
    addRestoreKey(key: BackupKey, max: number): Promise<boolean>;
    setStatus(backupId: string, status: ClinicStatus, at: number): Promise<boolean>;
    recordUpload(backupId: string, at: number, bytes: number): Promise<void>;
    listClinics(): Promise<BackupClinic[]>;
    /** False if this nonce was already used by this key. */
    useNonce(keyId: string, nonce: string, ttlSeconds: number): Promise<boolean>;
    /** Adds one to a counter that expires, and returns the new total. */
    count(bucket: string, ttlSeconds: number): Promise<number>;
}

export interface StoredCopy {
    versionId: string;
    bytes: number;
    uploadedAt: number;
}

export interface PresignedRequest {
    url: string;
    /** Headers the client must send exactly; they are part of the signature. */
    headers: Record<string, string>;
}

export interface BackupStorage {
    /** A link that uploads exactly these bytes to `key`, and nothing else. */
    presignPut(key: string, size: number, sha256Base64: string, expiresSeconds: number): Promise<PresignedRequest>;
    /** Every stored version of `key`, newest first. */
    listCopies(key: string): Promise<StoredCopy[]>;
    presignGet(key: string, versionId: string, expiresSeconds: number): Promise<string>;
}
