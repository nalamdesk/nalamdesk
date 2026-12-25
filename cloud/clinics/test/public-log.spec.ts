import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'host', 'public-log.sh');
const filter = (text: string) => spawnSync('bash', [SCRIPT, 'demo-clinic', 'demo-two', 'demo'], { input: text, encoding: 'utf8' }).stdout;

describe('what a public build log may say', () => {
    it('hides the link name of any clinic that is not our own, wherever it shows', () => {
        const hidden = filter([
            "Clinic 'sunrise' is running at https://sunrise.clinics-sandbox.example.in",
            "nalamdesk-host: could not handle the upgrade request of 'sunrise'",
            "Clinic 'sunrise' restored from s3://bkt/clinics/sunrise/latest.ndbackup",
            '2026-12-25T10:06:12+00:00 815919 clinics/sunrise/manual.ndbackup',
            'nd-caddy nd-sunrise nd-scale-3',
            'see: journalctl -u nalamdesk-clinic@sunrise ; /nalamdesk/sandbox/clinics/sunrise/handoff'
        ].join('\n'));
        expect(hidden).not.toContain('sunrise');
        expect(hidden).toContain('nd-caddy nd-hidden nd-scale-3');
        expect(hidden).toContain("Clinic 'hidden' is running at https://hidden.clinics-sandbox.example.in");
    });

    it('leaves our own test clinics and everything else alone', () => {
        const text = [
            "Clinic 'demo-clinic' is running at https://demo-clinic.clinics-sandbox.example.in",
            'nd-demo nd-demo-clinic nd-demo-two nd-signup',
            'clinics/demo-two/latest.ndbackup',
            "This host stops at 2027-01-31 18:00:00 UTC. The clinic's disk can't be read."
        ].join('\n') + '\n';
        expect(filter(text)).toBe(text);
    });
});
