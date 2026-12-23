import {
    CompleteMultipartUploadCommand, CreateMultipartUploadCommand, GetObjectCommand, ListObjectVersionsCommand,
    ListPartsCommand, S3Client, UploadPartCommand
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { BackupStorage, PendingUpload, StoredCopy, UploadedPart } from './ports.js';

export function backupS3Client(region?: string, extra: ConstructorParameters<typeof S3Client>[0] = {}): S3Client {
    // Without this the SDK signs a CRC32 of an empty body into upload links.
    return new S3Client({ ...(region ? { region } : {}), requestChecksumCalculation: 'WHEN_REQUIRED', ...extra });
}

export class S3BackupStorage implements BackupStorage {
    constructor(private readonly bucket: string, private readonly client: S3Client = backupS3Client()) {}

    async startUpload(key: string, size: number, sha256Base64: string, expiresSeconds: number): Promise<PendingUpload> {
        const { UploadId: uploadId } = await this.client.send(new CreateMultipartUploadCommand({
            Bucket: this.bucket, Key: key, ChecksumAlgorithm: 'SHA256'
        }));
        if (!uploadId) throw new Error('S3 started no upload.');
        // The upload ID, part number, length and checksum are all signed, so the
        // link writes these exact bytes into that one part or nothing.
        const url = await getSignedUrl(this.client, new UploadPartCommand({
            Bucket: this.bucket, Key: key, UploadId: uploadId, PartNumber: 1, ContentLength: size, ChecksumSHA256: sha256Base64
        }), {
            expiresIn: expiresSeconds,
            signableHeaders: new Set(['content-length']),
            unhoistableHeaders: new Set(['x-amz-checksum-sha256', 'x-amz-sdk-checksum-algorithm'])
        });
        return { uploadId, url, headers: { 'x-amz-checksum-sha256': sha256Base64 } };
    }

    async uploadedPart(key: string, uploadId: string): Promise<UploadedPart | null> {
        try {
            const { Parts } = await this.client.send(new ListPartsCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId }));
            const part = Parts?.find((entry) => entry.PartNumber === 1);
            return part?.ETag && part.ChecksumSHA256
                ? { etag: part.ETag, sha256: part.ChecksumSHA256, bytes: part.Size ?? 0 }
                : null;
        } catch (error) {
            // A made-up, finished or expired upload ID.
            if (['NoSuchUpload', 'InvalidArgument'].includes((error as Error).name)) return null;
            throw error;
        }
    }

    async completeUpload(key: string, uploadId: string, part: UploadedPart): Promise<void> {
        await this.client.send(new CompleteMultipartUploadCommand({
            Bucket: this.bucket, Key: key, UploadId: uploadId,
            MultipartUpload: { Parts: [{ PartNumber: 1, ETag: part.etag, ChecksumSHA256: part.sha256 }] }
        }));
    }

    async listCopies(key: string): Promise<StoredCopy[]> {
        const result = await this.client.send(new ListObjectVersionsCommand({ Bucket: this.bucket, Prefix: key }));
        return (result.Versions ?? [])
            .filter((version) => version.Key === key && version.VersionId)
            .map((version) => ({ versionId: version.VersionId!, bytes: version.Size ?? 0, uploadedAt: version.LastModified?.getTime() ?? 0 }))
            .sort((a, b) => b.uploadedAt - a.uploadedAt);
    }

    presignGet(key: string, versionId: string, expiresSeconds: number): Promise<string> {
        return getSignedUrl(this.client, new GetObjectCommand({ Bucket: this.bucket, Key: key, VersionId: versionId }), { expiresIn: expiresSeconds });
    }
}
