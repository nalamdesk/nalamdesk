import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// Runs host/apply.sh beside a stand-in install.sh that only prints what a run would.
const HOST = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'host');

let dir: string;
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nd-apply-'));
    for (const name of ['apply.sh', 'public-log.sh']) fs.copyFileSync(path.join(HOST, name), path.join(dir, name));
    fs.writeFileSync(path.join(dir, 'host.env'), 'DEMO_CLINICS="ours"\n');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function apply(...lines: string[]) {
    fs.writeFileSync(path.join(dir, 'install.sh'), lines.map((line) => `echo "${line}"\n`).join(''));
    return spawnSync('bash', [path.join(dir, 'apply.sh')], { env: { ...process.env, APPLY_LOG: path.join(dir, 'apply.log') }, encoding: 'utf8' });
}

describe('apply.sh', () => {
    it('succeeds when every clinic moved', () => {
        expect(apply("Clinic 'ours' moved from 0.0.19 to 0.0.19.", 'NalamDesk host ready.').status).toBe(0);
    });

    it('fails the deploy when a clinic stayed on its old version', () => {
        const result = apply("clinic 'ours' was not upgraded", 'NalamDesk host ready.');
        expect(result.status).toBe(1);
        expect(result.stdout).toContain("clinic 'ours' was not upgraded");
        expect(result.stderr).toContain('not upgraded to this deploy');
    });
});
