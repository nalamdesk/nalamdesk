import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fakeS3, FakeS3 } from '../../sealed/testing/fake-s3';
import { credentialsFrom, S3Offsite, sign } from './offsite';

// AWS's example secret. The key's id is not part of what is signed, so it is a placeholder.
const keys = { accessKeyId: 'example-key-id', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' };
const EMPTY = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

let s3: FakeS3;
let offsite: S3Offsite;
const bytes = (text: string) => Buffer.from(text);

beforeEach(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    s3 = await fakeS3();
    offsite = new S3Offsite({
        bucket: 'records', region: 'ap-south-1', prefix: 'sealed/', via: s3.url,
        credentials: async () => keys, delaysMs: [1, 1]
    });
});

afterEach(async () => {
    await s3.close();
    vi.restoreAllMocks();
});

describe('the signature', () => {
    it("is the one AWS's own example gives", () => {
        const headers = sign({ method: 'GET', host: 'examplebucket.s3.amazonaws.com', path: '/test.txt', headers: { range: 'bytes=0-9' }, payloadHash: EMPTY },
            keys, 'us-east-1', new Date('2013-05-24T00:00:00.000Z'));
        expect(headers['authorization']).toBe('AWS4-HMAC-SHA256 Credential=example-key-id/20130524/us-east-1/s3/aws4_request,' +
            'SignedHeaders=host;range;x-amz-content-sha256;x-amz-date,Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
        expect(headers).not.toHaveProperty('host');
    });

    it('counts a run of spaces in a header as one', () => {
        const signed = (range: string) => sign({ method: 'GET', host: 'h', path: '/a', headers: { range }, payloadHash: EMPTY },
            keys, 'ap-south-1', new Date(0))['authorization'];
        expect(signed('  bytes=0-9,   20-29 ')).toBe(signed('bytes=0-9, 20-29'));
    });

    it('covers a temporary key\'s token', () => {
        const headers = sign({ method: 'GET', host: 'h', path: '/a', headers: {}, payloadHash: EMPTY },
            { ...keys, sessionToken: 'token' }, 'ap-south-1', new Date());
        expect(headers['x-amz-security-token']).toBe('token');
        expect(headers['authorization']).toContain('x-amz-security-token');
    });
});

describe('a copy in S3', () => {
    it('creates a name once, and says what holds it', async () => {
        expect(await offsite.create('clinic-1/entries/1', bytes('first'))).toBeNull();
        expect(await offsite.create('clinic-1/entries/1', bytes('first'))).toBeNull();
        expect((await offsite.create('clinic-1/entries/1', bytes('second')))!.toString()).toBe('first');
        expect(s3.objects.get('sealed/clinic-1/entries/1')!.toString()).toBe('first');
    });

    it('finds its own save when the answer was lost', async () => {
        let lost = 1;
        s3.fail = (method) => method === 'PUT' && lost-- > 0 ? 'lost' : null;
        expect(await offsite.create('a', bytes('mine'))).toBeNull();
        expect(s3.requests).toEqual(['PUT sealed/a', 'PUT sealed/a', 'GET sealed/a']);
    });

    it('sends again when S3 says it was busy with the name', async () => {
        let busy = 2;
        s3.fail = () => busy-- > 0 ? 409 : null;
        expect(await offsite.create('a', bytes('mine'))).toBeNull();
    });

    it('says it cannot confirm when S3 keeps failing', async () => {
        s3.fail = () => 500;
        await expect(offsite.create('a', bytes('mine'))).rejects.toMatchObject({ status: 503, message: expect.stringContaining('could not be confirmed') });
        expect(s3.requests).toHaveLength(3);
    });

    it('removes, also what is not there', async () => {
        await offsite.create('a', bytes('mine'));
        await offsite.remove('a');
        await offsite.remove('a');
        expect(s3.objects.size).toBe(0);
    });
});

describe('the credentials', () => {
    it('come from the file the host renews, read each time', async () => {
        const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'credentials-'));
        const file = path.join(folder, 'credentials.json');
        const write = (id: string) => fs.writeFile(file, JSON.stringify({ Credentials: { AccessKeyId: id, SecretAccessKey: 's', SessionToken: 't' } }));
        const read = credentialsFrom({ NALAMDESK_SEALED_CREDENTIALS: file });
        await write('one');
        expect(await read()).toEqual({ accessKeyId: 'one', secretAccessKey: 's', sessionToken: 't' });
        await write('two');
        expect((await read()).accessKeyId).toBe('two');
        await fs.rm(folder, { recursive: true, force: true });
    });

    it('or from the usual variables', async () => {
        expect(await credentialsFrom({ AWS_ACCESS_KEY_ID: 'a', AWS_SECRET_ACCESS_KEY: 'b' })()).toMatchObject({ accessKeyId: 'a' });
        await expect(credentialsFrom({})()).rejects.toThrow('No AWS credentials');
    });
});
