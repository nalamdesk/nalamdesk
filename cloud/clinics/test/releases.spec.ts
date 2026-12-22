import * as fs from 'node:fs';
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { describe, expect, it } from 'vitest';
import { ClinicBackupsStack } from '../infra/backups-stack.js';
import { ClinicReleasesStack } from '../infra/releases-stack.js';
import { parseReleases } from '../infra/releases.js';

const entry = { version: 'v0.0.16', digest: `sha256:${'a'.repeat(64)}`, notes: 'Queue fix', security: false, audience: 'all', offeredToAll: '2027-01-05' };
const parse = (...releases: object[]) => parseReleases(JSON.stringify({ releases }));

describe('releases.json', () => {
    it('as committed is valid', () => {
        expect(() => parseReleases(fs.readFileSync(new URL('../releases.json', import.meta.url), 'utf8'))).not.toThrow();
    });

    it('takes a release for the test clinic, then for everyone', () => {
        const { offeredToAll: _, ...test } = { ...entry, audience: 'test' };
        expect(parse(test)).toHaveLength(1);
        expect(parse(entry)).toEqual([entry]);
        expect(parse({ ...entry, security: true, deadlineDays: 2 })).toHaveLength(1);
    });

    it.each([
        ['a tag that moves', { version: 'latest' }],
        ['no digest', { digest: 'v0.0.16' }],
        ['no notes', { notes: ' ' }],
        ['a clinic\'s name', { clinic: 'sunrise' }],
        ['another audience', { audience: 'sunrise' }],
        ['no date for everyone', { offeredToAll: undefined }],
        ['a date that does not exist', { offeredToAll: '2027-02-30' }],
        ['a shorter deadline for a normal release', { deadlineDays: 2 }],
        ['a longer deadline for a security fix', { security: true, deadlineDays: 30 }]
    ])('refuses %s', (_what, change) => {
        expect(() => parse({ ...entry, ...change })).toThrow();
    });

    it('refuses the same release twice', () => {
        expect(() => parse(entry, entry)).toThrow('listed twice');
    });
});

describe('ClinicReleasesStack', () => {
    it('only puts a file in the host\'s bucket', () => {
        const app = new App();
        const env = { account: '111111111111', region: 'ap-south-1' };
        const bucket: s3.IBucket = new ClinicBackupsStack(app, 'B', { env }).bucket;
        const template = Template.fromStack(new ClinicReleasesStack(app, 'R', { env, bucket, releases: parse(entry) }));
        template.hasResourceProperties('Custom::CDKBucketDeployment', { DestinationBucketKeyPrefix: 'releases/', SourceObjectKeys: Match.anyValue() });
        template.resourceCountIs('AWS::EC2::Instance', 0);
    });
});
