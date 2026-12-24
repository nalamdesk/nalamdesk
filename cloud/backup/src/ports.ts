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
    /** Set while the clinic waits for approval: the key goes when the request lapses. */
    expiresAt?: number;
}

export interface BackupStore {
    getKey(keyId: string): Promise<BackupKey | null>;
    getClinic(backupId: string): Promise<BackupClinic | null>;
    /**
     * Writes a new clinic with its two keys. False if either key belongs to
     * another clinic. May replace a waiting request with the same backupId.
     */
    createClinic(clinic: BackupClinic, keys: BackupKey[]): Promise<boolean>;
    /** Makes `key` the clinic's upload key. False if that key belongs to another clinic. */
    setUploadKey(backupId: string, key: BackupKey): Promise<boolean>;
    /** Registers one more recovery code. False if the key is another clinic's or `max` is reached. */
    addRestoreKey(key: BackupKey, max: number): Promise<boolean>;
    /** Approving also stops the clinic and its keys from expiring. */
    setStatus(backupId: string, status: ClinicStatus, at: number): Promise<boolean>;
    recordUpload(backupId: string, at: number, bytes: number): Promise<void>;
    listClinics(): Promise<BackupClinic[]>;
    /** False if this nonce was already used by this key. */
    useNonce(keyId: string, nonce: string, ttlSeconds: number): Promise<boolean>;
    /** Adds one to a counter that expires, and returns the new total. */
    count(bucket: string, ttlSeconds: number): Promise<number>;
    /** A counter's total, without adding to it. */
    counted(bucket: string): Promise<number>;
    /** False while someone else holds the lock; it lapses after `ttlSeconds`. */
    lock(name: string, ttlSeconds: number): Promise<boolean>;
    unlock(name: string): Promise<void>;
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

export interface PendingUpload extends PresignedRequest {
    uploadId: string;
}

/** Bytes received for an upload that is not a stored copy yet. */
export interface UploadedPart {
    etag: string;
    sha256: string;
    bytes: number;
}

/**
 * An upload is an S3 multipart upload of one part. The link can only write that
 * part, so using it again replaces the same bytes instead of adding a copy, and
 * the clinic cannot turn it into a copy: only the service can, once.
 */
export interface BackupStorage {
    /** A link that uploads exactly these bytes to `key`, and nothing else. */
    startUpload(key: string, size: number, sha256Base64: string, expiresSeconds: number): Promise<PendingUpload>;
    /** Null if nothing arrived, or the upload is finished or gone. */
    uploadedPart(key: string, uploadId: string): Promise<UploadedPart | null>;
    /** Makes the uploaded part a stored copy and closes the upload. */
    completeUpload(key: string, uploadId: string, part: UploadedPart): Promise<void>;
    /** Every stored version of `key`, newest first. */
    listCopies(key: string): Promise<StoredCopy[]>;
    presignGet(key: string, versionId: string, expiresSeconds: number): Promise<string>;
}
