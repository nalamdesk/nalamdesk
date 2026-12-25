import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

const root = path.join(__dirname, '..', '..', '..');
const script = path.join(root, 'desktop', 'scripts', 'check-release-addresses.js');
const run = (env: Record<string, string>) => spawnSync(process.execPath, [script], { env, encoding: 'utf8' });
const SANDBOX = 'https://abdm-sandbox.cloud.example.com';
const PRODUCTION = 'https://abdm.cloud.example.com';

describe('the release address check', () => {
    it.each(['NALAMDESK_RELAY_URL', 'NALAMDESK_BOOKING_API_URL', 'NALAMDESK_BACKUP_API_URL'])(
        'stops a release with a sandbox %s', (name) => {
            const result = run({ [name]: SANDBOX });
            expect(result.status).toBe(1);
            expect(result.stderr).toContain(`${name}=${SANDBOX}`);
        });

    it('lets a ticked test build through, and says what it is', () => {
        const result = run({ NALAMDESK_RELAY_URL: SANDBOX, NALAMDESK_TEST_BUILD: 'true' });
        expect(result.status).toBe(0);
        expect(result.stdout).toContain('not for real clinics');
    });

    it('lets production addresses, and none at all, through', () => {
        expect(run({ NALAMDESK_RELAY_URL: PRODUCTION, NALAMDESK_TEST_BUILD: 'false' }).status).toBe(0);
        expect(run({ NALAMDESK_RELAY_URL: '' }).status).toBe(0);
    });

    it('runs before a release is tagged', () => {
        const workflow = fs.readFileSync(path.join(root, '.github', 'workflows', 'build.yml'), 'utf8');
        const check = workflow.indexOf('check-release-addresses.js');
        expect(check).toBeGreaterThan(-1);
        expect(check).toBeLessThan(workflow.indexOf('git tag $NEW_TAG'));
    });
});
