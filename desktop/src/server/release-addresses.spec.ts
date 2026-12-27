import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

const root = path.join(__dirname, '..', '..', '..');
const script = path.join(root, 'desktop', 'scripts', 'check-release-addresses.js');
const run = (env: Record<string, string>) => spawnSync(process.execPath, [script], { env, encoding: 'utf8' });
const SANDBOX = 'https://abdm-sandbox.cloud.example.com';
const PRODUCTION = 'https://abdm.cloud.example.com';

describe('the release address check', () => {
    const { stampedAddress } = require(script);

    it.each(['NALAMDESK_RELAY_URL', 'NALAMDESK_BOOKING_API_URL', 'NALAMDESK_BACKUP_API_URL', 'NALAMDESK_BILLING_API_URL'])(
        'leaves a sandbox %s out of a public release', (name) => {
            expect(stampedAddress({ [name]: SANDBOX, NALAMDESK_PUBLIC_RELEASE: 'true' }, name)).toBeNull();
            const result = run({ [name]: SANDBOX });
            expect(result.status).toBe(0);
            expect(result.stdout).toContain(`leaves out ${name}=${SANDBOX}`);
        });

    it.each([
        'abdm-sandbox.cloud.example.com',
        'https://api.abdm-sandbox.cloud.example.com',
        'https://sandbox-relay.cloud.example.com',
        'https://abc.execute-api.example.com/sandbox/relay',
        'http://abdm.cloud.example.com',
        'localhost:3900',
        'https://localhost:3900',
        'https://127.0.0.1',
        'https://[::1]:3900',
        'https://relay.test.example.com',
        'https://api-staging.example.com',
        'https://dev.example.com',
        'https://abdm.cloud.nalamdesk.com',
        'https://backup.cloud.nalamdesk.com',
        'https://CLOUD.nalamdesk.com.'
    ])('leaves %s out of a public release', (address) => {
        expect(stampedAddress({ NALAMDESK_RELAY_URL: address, NALAMDESK_PUBLIC_RELEASE: 'true' }, 'NALAMDESK_RELAY_URL')).toBeNull();
    });

    it.each(['https://app.nalamdesk.com', 'https://relay.app.nalamdesk.com', 'https://latest.example.com', 'https://devices.example.com'])(
        'keeps %s in a public release', (address) => {
            expect(stampedAddress({ NALAMDESK_RELAY_URL: address, NALAMDESK_PUBLIC_RELEASE: 'true' }, 'NALAMDESK_RELAY_URL')).toBe(address);
        });

    it('keeps the sandbox in a test build and a developer build', () => {
        for (const flag of ['false', undefined]) {
            expect(stampedAddress({ NALAMDESK_RELAY_URL: SANDBOX, NALAMDESK_PUBLIC_RELEASE: flag }, 'NALAMDESK_RELAY_URL')).toBe(SANDBOX);
        }
        const result = run({ NALAMDESK_RELAY_URL: SANDBOX, NALAMDESK_TEST_BUILD: 'true' });
        expect(result.stdout).toContain('not for real clinics');
        expect(result.stdout).not.toContain('demo mode');
    });

    it('keeps a production address, and says when a release cannot pair', () => {
        expect(stampedAddress({ NALAMDESK_RELAY_URL: PRODUCTION, NALAMDESK_PUBLIC_RELEASE: 'true' }, 'NALAMDESK_RELAY_URL')).toBe(PRODUCTION);
        expect(run({ NALAMDESK_RELAY_URL: PRODUCTION }).stdout).not.toContain('::warning::');
        for (const address of ['', SANDBOX]) expect(run({ NALAMDESK_RELAY_URL: address }).stdout).toContain('cannot pair with NalamDesk Cloud');
    });

    it('leaves ABDM out of a public release, and keeps it in test and developer builds', () => {
        const { abdmInBuild } = require(script);
        expect(abdmInBuild({ NALAMDESK_PUBLIC_RELEASE: 'true', NALAMDESK_RELAY_URL: PRODUCTION })).toBe(false);
        for (const flag of ['false', undefined]) expect(abdmInBuild({ NALAMDESK_PUBLIC_RELEASE: flag })).toBe(true);
        expect(run({ NALAMDESK_RELAY_URL: SANDBOX }).stdout).toContain('built without ABDM');
        expect(run({ NALAMDESK_RELAY_URL: SANDBOX, NALAMDESK_TEST_BUILD: 'true' }).stdout).not.toContain('without ABDM');
        expect(fs.readFileSync(path.join(root, 'desktop', 'scripts', 'stamp-build-identity.js'), 'utf8'))
            .toContain('abdm: abdmInBuild(process.env)');
    });

    it('puts sealed records only into a test build that asks for them', () => {
        const { sealedInBuild } = require(script);
        expect(sealedInBuild({ NALAMDESK_SEALED_INSTALLER: 'true' })).toBe(true);
        expect(sealedInBuild({})).toBe(false);
        expect(sealedInBuild({ NALAMDESK_SEALED_INSTALLER: 'true', NALAMDESK_PUBLIC_RELEASE: 'true' })).toBe(false);
        expect(fs.readFileSync(path.join(root, 'desktop', 'scripts', 'stamp-build-identity.js'), 'utf8'))
            .toContain('sealed: sealedInBuild(process.env)');
        expect(workflowFile('build.yml')).toContain('NALAMDESK_SEALED_INSTALLER: ${{ inputs.test_build }}');
    });

    it('says when a release will offer no pairing or booking', () => {
        expect(run({ NALAMDESK_RELAY_URL: SANDBOX }).stdout).toContain('neither pairing nor online booking');
        expect(run({ NALAMDESK_RELAY_URL: PRODUCTION }).stdout).toContain('no online booking');
        expect(run({ NALAMDESK_RELAY_URL: PRODUCTION, NALAMDESK_BOOKING_API_URL: PRODUCTION }).stdout).not.toContain('booking');
        expect(run({ NALAMDESK_RELAY_URL: SANDBOX, NALAMDESK_TEST_BUILD: 'true' }).stdout).not.toContain('booking');
        expect(fs.readFileSync(path.join(root, 'desktop', 'scripts', 'stamp-build-identity.js'), 'utf8'))
            .toContain("publicRelease: process.env.NALAMDESK_PUBLIC_RELEASE === 'true'");
        // Without the booking address a release could never offer booking.
        for (const file of ['build.yml', 'server-package.yml']) expect(workflowFile(file)).toContain('NALAMDESK_BOOKING_API_URL');
    });

    const workflowFile = (name: string) => fs.readFileSync(path.join(root, '.github', 'workflows', name), 'utf8');

    it('is what every released build stamps with', () => {
        expect(fs.readFileSync(path.join(root, 'desktop', 'scripts', 'stamp-build-identity.js'), 'utf8'))
            .toContain("stampedAddress(process.env, 'NALAMDESK_RELAY_URL')");
        expect(workflowFile('build.yml')).toContain('NALAMDESK_PUBLIC_RELEASE: ${{ !inputs.test_build }}');
        const server = workflowFile('server-package.yml');
        expect(server).toContain("NALAMDESK_PUBLIC_RELEASE: ${{ inputs.tag != '' && !inputs.test_build }}");
        expect(server.match(/NALAMDESK_PUBLIC_RELEASE=\$\{\{ env\.NALAMDESK_PUBLIC_RELEASE \}\}/g)).toHaveLength(2);
        expect(fs.readFileSync(path.join(root, 'desktop', 'packaging', 'server', 'Dockerfile'), 'utf8'))
            .toContain('ARG NALAMDESK_PUBLIC_RELEASE');
    });

    it('speaks up before a release is tagged', () => {
        const workflow = workflowFile('build.yml');
        const check = workflow.indexOf('check-release-addresses.js');
        expect(check).toBeGreaterThan(-1);
        expect(check).toBeLessThan(workflow.indexOf('git tag $NEW_TAG'));
    });

    it('keeps a test build from reaching installed copies', () => {
        const workflow = workflowFile('build.yml');
        expect(workflow).toContain('if: ${{ !inputs.test_build && needs.build-and-release.result');
        expect(workflow).toContain('test_build: ${{ inputs.test_build }}');
    });

    it('pushes no test image where clinics install from', () => {
        const server = workflowFile('server-package.yml');
        // The image's login, push and manifest.
        expect(server.match(/if: inputs\.tag != '' && !inputs\.test_build/g)).toHaveLength(3);
        const clinics = workflowFile('deploy-clinics.yml');
        expect(clinics).toContain('outputs: type=docker,dest=');
        expect(clinics).not.toContain('push: true');
    });

    it.each(['RELAY', 'BOOKING_API', 'BACKUP_API', 'BILLING_API'])('gives a test build its own %s address', (service) => {
        for (const file of ['build.yml', 'server-package.yml']) {
            const lines = workflowFile(file).split('\n').filter((line) => line.trim().startsWith(`NALAMDESK_${service}_URL: `));
            expect(lines.length).toBeGreaterThan(0);
            // The release variable is read only where the build is public, the test one everywhere else.
            for (const line of lines) {
                expect(line).toMatch(new RegExp(`!inputs\\.test_build && vars\\.NALAMDESK_${service}_URL\\)`));
                expect(line).toContain(`vars.NALAMDESK_TEST_${service}_URL`);
            }
        }
        expect(workflowFile('deploy-clinics.yml')).not.toContain(`vars.NALAMDESK_${service}_URL`);
    });
});
