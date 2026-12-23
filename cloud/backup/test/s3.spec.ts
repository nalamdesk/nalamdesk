import { describe, expect, it } from 'vitest';
import { backupS3Client, S3BackupStorage } from '../src/s3.js';

const storage = new S3BackupStorage('copies', backupS3Client('ap-south-1', { credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret' } }));

describe('presigned links', () => {
    it('signs the length and checksum, so a link uploads only those bytes', async () => {
        const sha256 = Buffer.alloc(32, 7).toString('base64');
        const link = await storage.presignPut('clinics/abc/backup.ndbackup', 1234, sha256, 900);
        const url = new URL(link.url);
        expect(url.pathname).toContain('clinics/abc/backup.ndbackup');
        const signed = url.searchParams.get('X-Amz-SignedHeaders')!.split(';');
        expect(signed).toEqual(expect.arrayContaining(['content-length', 'x-amz-checksum-sha256', 'host']));
        expect(url.searchParams.get('X-Amz-Expires')).toBe('900');
        expect(link.headers).toEqual({ 'x-amz-checksum-sha256': sha256 });
        // Nothing may be added as a query parameter that the client could leave out.
        expect(url.search).not.toContain('x-amz-checksum-crc32');
    });

    it('reads one version', async () => {
        const url = new URL(await storage.presignGet('clinics/abc/backup.ndbackup', 'v1', 900));
        expect(url.searchParams.get('versionId')).toBe('v1');
    });
});
