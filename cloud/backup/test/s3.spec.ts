import { CompleteMultipartUploadCommand, CreateMultipartUploadCommand, ListPartsCommand, S3Client } from '@aws-sdk/client-s3';
import { describe, expect, it } from 'vitest';
import { backupS3Client, S3BackupStorage } from '../src/s3.js';

const KEY = 'clinics/abc/backup.ndbackup';
const options = { credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret' } };

/** Signs links for real, and answers the calls that would reach S3. */
function stubbed(answer: (command: unknown) => unknown) {
    const client = backupS3Client('ap-south-1', options);
    const sent: any[] = [];
    client.send = (async (command: unknown) => { sent.push(command); return answer(command); }) as S3Client['send'];
    return { storage: new S3BackupStorage('copies', client), sent };
}

describe('upload links', () => {
    it('writes only one part of one upload, with the length and checksum signed', async () => {
        const sha256 = Buffer.alloc(32, 7).toString('base64');
        const { storage, sent } = stubbed(() => ({ UploadId: 'upload-id' }));
        const upload = await storage.startUpload(KEY, 1234, sha256, 900);
        expect(sent).toHaveLength(1);
        expect(sent[0]).toBeInstanceOf(CreateMultipartUploadCommand);
        expect(sent[0].input).toMatchObject({ Bucket: 'copies', Key: KEY, ChecksumAlgorithm: 'SHA256' });
        const url = new URL(upload.url);
        expect(url.pathname).toContain(KEY);
        expect(url.searchParams.get('uploadId')).toBe('upload-id');
        expect(url.searchParams.get('partNumber')).toBe('1');
        const signed = url.searchParams.get('X-Amz-SignedHeaders')!.split(';');
        // Exactly these: a signed header the client is not given would break the upload.
        expect(signed.sort()).toEqual(['content-length', 'host', 'x-amz-checksum-sha256']);
        expect(url.searchParams.get('X-Amz-Expires')).toBe('900');
        expect(upload.headers).toEqual({ 'x-amz-checksum-sha256': sha256 });
        // Nothing may be added as a query parameter that the client could leave out.
        expect(url.search).not.toContain('x-amz-checksum-crc32');
    });

    it('completes exactly the part that arrived', async () => {
        const part = { PartNumber: 1, ETag: '"e"', ChecksumSHA256: 'c2hh', Size: 1234 };
        const { storage, sent } = stubbed((command) => (command instanceof ListPartsCommand ? { Parts: [part] } : {}));
        const found = await storage.uploadedPart(KEY, 'upload-id');
        expect(found).toEqual({ etag: '"e"', sha256: 'c2hh', bytes: 1234 });
        await storage.completeUpload(KEY, 'upload-id', found!);
        expect(sent[1]).toBeInstanceOf(CompleteMultipartUploadCommand);
        expect(sent[1].input).toMatchObject({
            Key: KEY, UploadId: 'upload-id', MultipartUpload: { Parts: [{ PartNumber: 1, ETag: '"e"', ChecksumSHA256: 'c2hh' }] }
        });
    });

    it('finds nothing for a finished or made-up upload', async () => {
        const { storage } = stubbed(() => { throw Object.assign(new Error('gone'), { name: 'NoSuchUpload' }); });
        expect(await storage.uploadedPart(KEY, 'upload-id')).toBeNull();
    });
});

describe('download links', () => {
    it('reads one version', async () => {
        const storage = new S3BackupStorage('copies', backupS3Client('ap-south-1', options));
        const url = new URL(await storage.presignGet(KEY, 'v1', 120));
        expect(url.searchParams.get('versionId')).toBe('v1');
        expect(url.searchParams.get('X-Amz-Expires')).toBe('120');
    });
});
