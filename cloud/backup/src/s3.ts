import { GetObjectCommand, ListObjectVersionsCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { BackupStorage, PresignedRequest, StoredCopy } from './ports.js';

export function backupS3Client(region?: string, extra: ConstructorParameters<typeof S3Client>[0] = {}): S3Client {
    // Without this the SDK signs a CRC32 of an empty body into upload links.
    return new S3Client({ ...(region ? { region } : {}), requestChecksumCalculation: 'WHEN_REQUIRED', ...extra });
}

export class S3BackupStorage implements BackupStorage {
    constructor(private readonly bucket: string, private readonly client: S3Client = backupS3Client()) {}

    async presignPut(key: string, size: number, sha256Base64: string, expiresSeconds: number): Promise<PresignedRequest> {
        // The length and checksum are signed headers, so the link uploads these
        // exact bytes or nothing.
        const url = await getSignedUrl(this.client, new PutObjectCommand({
            Bucket: this.bucket, Key: key, ContentLength: size, ChecksumSHA256: sha256Base64
        }), {
            expiresIn: expiresSeconds,
            signableHeaders: new Set(['content-length']),
            unhoistableHeaders: new Set(['x-amz-checksum-sha256', 'x-amz-sdk-checksum-algorithm'])
        });
        return { url, headers: { 'x-amz-checksum-sha256': sha256Base64 } };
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
