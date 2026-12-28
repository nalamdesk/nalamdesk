import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { STUBS } from './stubs.js';

// Runs host/nalamdesk-host against stand-ins for docker, aws and systemctl,
// which log their arguments, so the script's own logic is what is tested.
const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'host', 'nalamdesk-host');

let dir: string;
let env: NodeJS.ProcessEnv;

function run(...args: string[]) {
    return spawnSync('bash', [SCRIPT, ...args], { env, encoding: 'utf8' });
}
const log = () => fs.readFileSync(path.join(dir, 'log'), 'utf8');
const IMAGES = 'ghcr.io/nalamdesk/nalamdesk-server';
const digest = (ref: string) => `${IMAGES}@sha256:${createHash('sha256').update(ref).digest('hex')}`;
const versionFile = (id: string) => path.join(dir, 'srv', 'versions', `${id}.env`);
const hostSetting = (key: string, value: string) => {
    const file = path.join(dir, 'host.env');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(new RegExp(`^${key}=.*$`, 'm'), `${key}=${value}`));
};
const release = (value: string) => fs.writeFileSync(path.join(dir, 'stubs', 'release'), value);
const sha = (ref: string) => createHash('sha256').update(ref).digest('hex');
/** Offers releases, the way releases.json does; each image holds the version it is listed as. */
function offer(...releases: Array<{ version: string; audience?: 'test' | 'all'; offeredDaysAgo?: number; security?: boolean; deadlineDays?: number; holds?: string }>) {
    fs.mkdirSync(path.join(dir, 'stubs', 'releases'), { recursive: true });
    const entries = releases.map(({ version, audience = 'all', offeredDaysAgo = 0, security = false, deadlineDays, holds }) => {
        const digestOf = sha(`${IMAGES}:${version}`);
        fs.writeFileSync(path.join(dir, 'stubs', 'releases', digestOf), `${holds ?? version.slice(1)}\n`);
        const day = new Date(Date.now() - offeredDaysAgo * 86_400_000).toISOString().slice(0, 10);
        return { version, digest: `sha256:${digestOf}`, notes: 'Fixes', security, audience, ...(audience === 'all' ? { offeredToAll: day } : {}), ...(deadlineDays ? { deadlineDays } : {}) };
    });
    fs.writeFileSync(path.join(dir, 'stubs', 'releases.json'), JSON.stringify({ releases: entries }));
}
const param = (name: string) => path.join(dir, 'stubs', `param${name.replace(/\//g, '_')}`);

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nd-host-'));
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    fs.mkdirSync(path.join(dir, 'stubs'));
    for (const [name, body] of Object.entries(STUBS)) fs.writeFileSync(path.join(bin, name), body, { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'log'), '');
    fs.writeFileSync(path.join(dir, 'host.env'), [
        'STAGE=sandbox', 'CLINIC_DOMAIN=clinics-sandbox.example.in', 'BACKUP_BUCKET=backups',
        'SERVER_IMAGE=ghcr.io/nalamdesk/nalamdesk-server:latest', `DATA_ROOT=${dir}/srv`, `RUN_ROOT=${dir}/run`,
        `CADDY_DIR=${dir}/caddy`, ''
    ].join('\n'));
    env = { PATH: `${bin}:${process.env.PATH}`, NALAMDESK_HOST_CONFIG: path.join(dir, 'host.env'), STUB_LOG: path.join(dir, 'log'), STUB_DIR: path.join(dir, 'stubs'), DATA_DIR: path.join(dir, 'srv'), ANSWER_SECONDS: '1' };
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('nalamdesk-host', () => {
    it('adds a clinic: vault key to Parameter Store, Caddy site, service, handoff', () => {
        const result = run('add', 'sunrise', 'Sunrise Clinic');
        expect(result.stderr).toBe('');
        expect(result.status).toBe(0);
        expect(result.stdout).toContain('https://sunrise.clinics-sandbox.example.in');
        expect(result.stdout).not.toContain('ABCD-EFGH');

        // The key went to Parameter Store without overwrite, and is the file init wrote.
        expect(log()).toMatch(/ssm put-parameter --name \/nalamdesk\/sandbox\/clinics\/sunrise\/vault-key --type SecureString .* --no-overwrite/);
        const stored = Buffer.from(fs.readFileSync(param('/nalamdesk/sandbox/clinics/sunrise/vault-key'), 'utf8'), 'base64');
        expect(stored).toEqual(fs.readFileSync(path.join(dir, 'run', 'sunrise', 'vault.key')));
        // Never on the data disk.
        expect(fs.readdirSync(path.join(dir, 'srv', 'clinics', 'sunrise'))).toEqual(['clinic.env']);

        expect(log()).toMatch(/docker run --rm --network none .* init --clinic-name Sunrise Clinic/);
        // Recorded before it ever runs: the release and the exact image.
        const record = `CLINIC_VERSION=0.0.15\nSERVER_IMAGE=${digest(`${IMAGES}:latest`)}`;
        expect(fs.readFileSync(param('/nalamdesk/sandbox/clinics/sunrise/version'), 'utf8')).toBe(record);
        expect(fs.readFileSync(versionFile('sunrise'), 'utf8')).toBe(`${record}\n`);
        expect(log().indexOf('clinics/sunrise/version')).toBeLessThan(log().indexOf('systemctl enable --now nalamdesk-clinic@sunrise'));
        expect(fs.readFileSync(path.join(dir, 'caddy', 'Caddyfile'), 'utf8')).toContain('sunrise.clinics-sandbox.example.in {\n\trate_limit {\n\t\tzone nd-sunrise {\n\t\t\tkey static\n\t\t\tevents 300\n\t\t\twindow 10s\n\t\t}\n\t}\n\treverse_proxy nd-sunrise:3000\n}');
        expect(log()).toContain('systemctl enable --now nalamdesk-clinic@sunrise.service');
        expect(log()).toContain('docker network connect nd-sunrise nd-caddy');
        expect(log()).toContain('docker exec nd-caddy caddy reload');

        const handoff = fs.readFileSync(param('/nalamdesk/sandbox/clinics/sunrise/handoff'), 'utf8');
        expect(handoff).toContain('Admin password: ');
        expect(handoff).toContain('Recovery code:  ABCD-EFGH');
        expect(handoff).toContain('Join code: JOIN-1234');
        // The migration log would not fit in a parameter.
        expect(handoff).not.toContain('Migrat');
        expect(log()).toContain('docker exec nd-sunrise nalamdesk-server backup');
        // The temporary secrets are gone.
        expect(fs.existsSync(path.join(dir, 'run', 'sunrise-init'))).toBe(false);
    });

    it('starts the clinic it added, whatever the other clinics are called', () => {
        run('add', 'sunrise', 'Sunrise Clinic');
        fs.writeFileSync(path.join(dir, 'log'), '');
        const result = run('add', 'lotus', 'Lotus Clinic');
        expect(result.status).toBe(0);
        expect(result.stdout).toContain("Clinic 'lotus' is running");
        expect(log()).toContain('systemctl enable --now nalamdesk-clinic@lotus.service');
        expect(log()).not.toContain('nalamdesk-clinic@sunrise');
        expect(log()).toContain('docker exec nd-lotus nalamdesk-server join-code');
    });

    it('never makes a second vault for a clinic that already has a key', () => {
        fs.writeFileSync(param('/nalamdesk/sandbox/clinics/sunrise/vault-key'), 'a2V5');
        const result = run('add', 'sunrise', 'Sunrise Clinic');
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain('already exists in Parameter Store');
        expect(log()).not.toContain('docker run');
    });

    it('refuses ids that are not safe names', () => {
        for (const id of ['Sunrise', 'a', '-x', 'a/b', 'a b']) {
            const result = run('add', id, 'Name');
            expect(result.status, id).not.toBe(0);
            expect(result.stderr).toContain('clinic ids are');
        }
    });

    it('prepares a clinic by putting its key on tmpfs, readable by the server user only', () => {
        run('add', 'sunrise', 'Sunrise Clinic');
        fs.rmSync(path.join(dir, 'run', 'sunrise'), { recursive: true });
        expect(run('prepare', 'sunrise').status).toBe(0);
        const key = path.join(dir, 'run', 'sunrise', 'vault.key');
        expect(fs.statSync(key).mode & 0o777).toBe(0o400);
        expect(fs.statSync(key).size).toBe(32);
    });

    it('clears a run lock left by a crash before starting a clinic', () => {
        run('add', 'sunrise', 'Sunrise Clinic');
        const lock = path.join(dir, 'srv', 'clinics', 'sunrise', 'server.pid');
        fs.writeFileSync(lock, '1');
        expect(run('prepare', 'sunrise').status).toBe(0);
        expect(fs.existsSync(lock)).toBe(false);
    });

    it('runs join codes and device commands only for clinics on this host', () => {
        expect(run('join-code', 'ghost').stderr).toContain("no clinic 'ghost'");
        run('add', 'sunrise', 'Sunrise Clinic');
        expect(run('join-code', 'sunrise', '--name', 'Front desk').stdout).toContain('JOIN-1234');
        expect(log()).toContain('docker exec nd-sunrise nalamdesk-server join-code --name Front desk');
        run('devices', 'sunrise', 'revoke', 'd1');
        expect(log()).toContain('docker exec nd-sunrise nalamdesk-server devices revoke d1');
        expect(run('devices', 'sunrise', 'delete-all').status).not.toBe(0);
    });

    it('copies only backup files off the host, one prefix per clinic', () => {
        run('add', 'sunrise', 'Sunrise Clinic');
        fs.mkdirSync(path.join(dir, 'srv', 'clinics', 'sunrise', 'backups'));
        expect(run('offsite').status).toBe(0);
        expect(log()).toContain(`aws s3 sync ${dir}/srv/clinics/sunrise/backups/ s3://backups/clinics/sunrise/ --exclude * --include *.ndbackup --only-show-errors`);
    });

    it('keeps only the newest backups on a clinic\'s disk, once S3 has them', () => {
        run('add', 'sunrise', 'Sunrise Clinic');
        const backups = path.join(dir, 'srv', 'clinics', 'sunrise', 'backups');
        fs.mkdirSync(backups);
        for (let day = 1; day <= 10; day++) {
            const file = path.join(backups, `day-${day}.ndbackup`);
            fs.writeFileSync(file, 'sealed');
            fs.utimesSync(file, day * 86_400, day * 86_400);
        }
        // Nothing goes while the copy to S3 fails.
        const aws = path.join(dir, 'bin', 'aws');
        const working = fs.readFileSync(aws, 'utf8');
        fs.writeFileSync(aws, '#!/bin/sh\nexit 1\n');
        expect(run('offsite').status).not.toBe(0);
        expect(fs.readdirSync(backups)).toHaveLength(10);
        fs.writeFileSync(aws, working);
        // Nor one that S3 does not answer for.
        fs.writeFileSync(path.join(dir, 'stubs', 'not-in-s3'), 'day-2.ndbackup\n');
        expect(run('offsite').status).toBe(0);
        expect(fs.readdirSync(backups).sort()).toEqual([10, 2, 4, 5, 6, 7, 8, 9].map((day) => `day-${day}.ndbackup`));
    });

    it('restores a clinic on a new host from S3 and Parameter Store', () => {
        run('add', 'sunrise', 'Sunrise Clinic');
        fs.rmSync(path.join(dir, 'srv'), { recursive: true });
        fs.rmSync(path.join(dir, 'run'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'stubs', 's3-clinic'), 'sunrise');
        fs.writeFileSync(path.join(dir, 'log'), '');

        const result = run('ensure', 'sunrise', 'Sunrise Clinic');
        expect(result.stderr).toBe('');
        expect(result.status).toBe(0);
        expect(log()).toContain('aws s3 cp s3://backups/clinics/sunrise/latest.ndbackup');
        expect(log()).toMatch(/docker run --rm --network none .* import \/run\/secrets\/backup.ndbackup/);
        expect(log()).not.toContain(' init ');
        expect(log()).not.toContain('put-parameter');
        expect(fs.existsSync(path.join(dir, 'srv', 'clinics', 'sunrise', 'clinic.env'))).toBe(true);
        expect(fs.existsSync(path.join(dir, 'run', 'sunrise-init'))).toBe(false);
        // Already here: nothing more to restore.
        fs.writeFileSync(path.join(dir, 'log'), '');
        expect(run('restore-all').status).toBe(0);
        expect(log()).not.toContain('docker run');
    });

    it('does not restore over a clinic, or one without a backup', () => {
        run('add', 'sunrise', 'Sunrise Clinic');
        expect(run('restore', 'sunrise').stderr).toContain('already on this host');
        expect(run('restore', 'sunset').stderr).toContain("no backup for 'sunset'");
    });

    it('backs up every clinic and copies it off before a shutdown', () => {
        run('add', 'sunrise', 'Sunrise Clinic');
        fs.mkdirSync(path.join(dir, 'srv', 'clinics', 'sunrise', 'backups'));
        fs.writeFileSync(path.join(dir, 'log'), '');
        expect(run('final-backup').status).toBe(0);
        expect(log()).toMatch(/docker exec nd-sunrise nalamdesk-server backup\n[\s\S]*aws s3 sync/);
    });

    it('gives each clinic a disk of its own, mounted again at boot', () => {
        fs.appendFileSync(path.join(dir, 'host.env'), `CLINIC_DISK=1G\nFSTAB=${dir}/fstab\n`);
        fs.writeFileSync(path.join(dir, 'fstab'), '');
        expect(run('add', 'sunrise', 'Sunrise Clinic').status).toBe(0);
        expect(fs.statSync(path.join(dir, 'srv', 'disks', 'sunrise.img')).size).toBe(1024 ** 3);
        expect(fs.readFileSync(path.join(dir, 'fstab'), 'utf8'))
            .toBe(`${dir}/srv/disks/sunrise.img ${dir}/srv/clinics/sunrise xfs loop,nofail,x-systemd.before=nalamdesk-caddy.service 0 0\n`);
        expect(log()).toContain(`mount ${dir}/srv/clinics/sunrise`);
    });

    it('lists clinics with their links', () => {
        run('add', 'sunrise', 'Sunrise Clinic');
        expect(run('list').stdout).toBe('sunrise\thttps://sunrise.clinics-sandbox.example.in\tactive\t0.0.15\n');
    });

    describe('the sealed records trial', () => {
        const SEALED_REF = 'nalamdesk-sealed:commit-abc';
        const invite = '/nalamdesk/sandbox/clinics/sealed/invite';
        const on = () => {
            fs.appendFileSync(path.join(dir, 'host.env'), ['SEALED=1', `SEALED_IMAGE=${SEALED_REF}`, 'SEALED_IMAGE_ARCHIVE=s3://assets/sealed.tar.gz', 'SEALED_DISK=',
                'SEALED_STORE_ROLE=arn:aws:iam::1:role/sealed', 'AWS_DEFAULT_REGION=ap-south-1', ''].join('\n'));
            fs.writeFileSync(path.join(dir, 'stubs', 'archive-image'), `${SEALED_REF}\n`);
        };
        const caddyfile = () => fs.readFileSync(path.join(dir, 'caddy', 'Caddyfile'), 'utf8');

        it('is not there unless the host has it on', () => {
            expect(run('sealed-setup').stderr).toContain('not on for this host');
            expect(run('caddy-refresh').status).toBe(0);
            expect(caddyfile()).not.toContain('sealed.');
            expect(run('offsite').status).toBe(0);
            expect(log()).not.toContain('sealed');
        });

        it('starts from the deploy\'s image, behind Caddy, with a first invitation kept once', () => {
            on();
            const result = run('sealed-setup');
            expect(result.stderr).toBe('');
            expect(result.status).toBe(0);
            expect(log()).toContain('aws s3 cp s3://assets/sealed.tar.gz -');
            expect(log()).not.toContain('docker pull');
            expect(log()).toContain('docker network create --internal nd-sealed');
            expect(log()).toContain('systemctl restart nalamdesk-sealed.service');
            expect(log()).toContain('docker network connect nd-sealed nd-caddy');
            // The service asks for S3 through Caddy as it starts, so Caddy is ready for it first.
            const restarted = log().indexOf('systemctl restart nalamdesk-sealed.service');
            for (const first of ['docker network connect nd-sealed nd-caddy', 'docker exec nd-caddy caddy reload']) {
                expect(log().indexOf(first)).toBeGreaterThan(-1);
                expect(log().indexOf(first)).toBeLessThan(restarted);
            }
            expect(caddyfile()).toContain('sealed.clinics-sandbox.example.in {\n\trate_limit {\n\t\tzone nd-sealed {\n\t\t\tkey {remote_host}');
            expect(caddyfile()).toContain('reverse_proxy nd-sealed:3900 {\n\t\tflush_interval -1');
            expect(fs.readFileSync(param(invite), 'utf8')).toBe('AAAAAAAAAAAAAAAAAAAAAA');
            expect(result.stdout).toContain('https://sealed.clinics-sandbox.example.in/app.html');
            expect(result.stdout).not.toContain('AAAAAAAA');

            fs.writeFileSync(path.join(dir, 'log'), '');
            expect(run('sealed-setup').status).toBe(0);
            expect(log()).not.toContain('invite.js');
            // What an earlier server kept is brought back once, not on every deploy.
            expect(log()).not.toContain('s3 sync');
        });

        it('copies what an earlier server had not yet sent, once, with the service stopped', () => {
            on();
            run('sealed-setup');
            const sync = `aws s3 sync ${dir}/srv/sealed/data/ s3://backups/sealed/ --exclude *.tmp --exclude .half-key --exclude .invites/* --exclude */files/* --only-show-errors`;
            const at = (line: string) => log().indexOf(line);
            expect(at('systemctl stop nalamdesk-sealed.service')).toBeGreaterThan(-1);
            expect(at(sync)).toBeGreaterThan(at('systemctl stop nalamdesk-sealed.service'));
            expect(at('systemctl restart nalamdesk-sealed.service')).toBeGreaterThan(at(sync));
            fs.writeFileSync(path.join(dir, 'log'), '');
            run('sealed-setup');
            expect(run('offsite').status).toBe(0);
            // The service sends each save itself from then on, and nothing else does.
            expect(log()).not.toContain('s3://backups/sealed/ ');
        });

        it('gives the service a key to the copy alone, and a way to it and nowhere else', () => {
            on();
            expect(run('sealed-setup').status).toBe(0);
            expect(run('sealed-prepare').status).toBe(0);
            expect(log()).toContain('aws sts assume-role --role-arn arn:aws:iam::1:role/sealed --role-session-name nalamdesk-sealed --duration-seconds 3600');
            const file = path.join(dir, 'run', 'sealed', 'credentials.json');
            expect(JSON.parse(fs.readFileSync(file, 'utf8')).Credentials.SessionToken).toBe('t');
            expect(fs.statSync(file).mode & 0o777).toBe(0o400);
            expect(log()).toContain('systemctl enable --now nalamdesk-sealed-check.timer nalamdesk-sealed-credentials.timer');
            const store = 'backups.s3.ap-south-1.amazonaws.com';
            expect(caddyfile()).toContain(`http://nd-caddy:8082 {\n\thandle /sealed/* {\n\t\treverse_proxy https://${store} {\n\t\t\theader_up Host ${store}\n\t\t}\n\t}\n\thandle {\n\t\trespond 404`);
            // A renewal that fails leaves the key in use, and says so.
            fs.writeFileSync(path.join(dir, 'stubs', 'no-role'), '');
            expect(run('sealed-credentials').status).not.toBe(0);
            expect(fs.existsSync(file)).toBe(true);
        });

        it('removes a clinic that left, from the service and from the copy', () => {
            on();
            run('sealed-setup');
            fs.writeFileSync(path.join(dir, 'log'), '');
            const clinic = 'clinic-0123456789abcdef';
            expect(run('sealed-delete', clinic).stdout).toContain(`Deleted ${clinic}`);
            expect(log()).toContain(`docker exec nd-sealed node /opt/sealed/invite.js --erase ${clinic}`);
            expect(log()).toContain('systemctl restart nalamdesk-sealed.service');
            expect(log()).toContain('aws s3 rm s3://backups/sealed/.recovery/aaaa --only-show-errors');
            expect(log()).toContain('aws s3 rm s3://backups/sealed/.organisations/100000000000 --only-show-errors');
            expect(log()).toContain(`aws s3 rm --recursive s3://backups/sealed/${clinic}/ --only-show-errors`);
            fs.writeFileSync(path.join(dir, 'log'), '');
            for (const wrong of ['', '..', 'clinic-1', `${clinic}/..`]) expect(run('sealed-delete', wrong).status).not.toBe(0);
            expect(log()).not.toContain('s3 rm');
            // Run again after being cut short, it still clears the copy, and says the disk held nothing.
            const again = run('sealed-delete', 'clinic-0000000000000000');
            expect(again.stdout).toContain('The disk held no clinic-0000000000000000');
            expect(log()).toContain('aws s3 rm --recursive s3://backups/sealed/clinic-0000000000000000/');
        });

        it('makes and takes back invitations', () => {
            on();
            expect(run('sealed-invite').stdout).toContain('Invitation: AAAAAAAAAAAAAAAAAAAAAA');
            expect(run('sealed-invite', '--cancel', 'BBBBBBBBBBBBBBBBBBBBBB').stdout).toContain('Cancelled.');
            expect(log()).toContain('docker exec nd-sealed node /opt/sealed/invite.js --cancel BBBBBBBBBBBBBBBBBBBBBB');
            expect(run('sealed-invite', '--cancel', 'x; rm -rf /').status).not.toBe(0);
        });

        it('restarts a service that stopped answering, and alerts once until it is back', () => {
            on();
            hostSetting('SEALED_DISK', '');
            fs.appendFileSync(path.join(dir, 'host.env'), 'ALERT_TOPIC_ARN=arn:aws:sns:x:1:alerts\nSEALED_FULL_PERCENT=101\n');
            fs.mkdirSync(path.join(dir, 'srv', 'sealed', 'data'), { recursive: true });
            expect(run('sealed-credentials').status).toBe(0);
            fs.writeFileSync(path.join(dir, 'stubs', 'sealed-down'), '');
            expect(run('sealed-check').status).toBe(0);
            expect(run('sealed-check').status).toBe(0);
            expect(log().match(/sns publish/g)).toHaveLength(1);
            expect(log()).toContain('systemctl restart nalamdesk-sealed.service');

            fs.rmSync(path.join(dir, 'stubs', 'sealed-down'));
            fs.writeFileSync(path.join(dir, 'log'), '');
            expect(run('sealed-check').status).toBe(0);
            expect(log()).not.toContain('sns publish');
            expect(log()).not.toContain('restart');
            fs.writeFileSync(path.join(dir, 'stubs', 'sealed-down'), '');
            run('sealed-check');
            expect(log()).toContain('sns publish');
        });

        it('says when the key to the copy has not been renewed', () => {
            on();
            fs.appendFileSync(path.join(dir, 'host.env'), 'ALERT_TOPIC_ARN=arn:aws:sns:x:1:alerts\nSEALED_FULL_PERCENT=101\n');
            fs.mkdirSync(path.join(dir, 'srv', 'sealed', 'data'), { recursive: true });
            expect(run('sealed-credentials').status).toBe(0);
            const file = path.join(dir, 'run', 'sealed', 'credentials.json');
            const old = new Date(Date.now() - 50 * 60_000);
            fs.utimesSync(file, old, old);
            expect(run('sealed-check').status).toBe(0);
            expect(log()).toContain('sns publish');
        });

        it('keeps the name sealed for itself', () => {
            expect(run('add', 'sealed', 'A Clinic').stderr).toContain('sealed records trial');
        });
    });

    it('passes shellcheck', () => {
        let available = true;
        try { execFileSync('shellcheck', ['--version']); } catch { available = false; }
        if (!available) return;
        const hostDir = path.dirname(SCRIPT);
        const result = spawnSync('shellcheck', [SCRIPT, path.join(hostDir, 'install.sh')], { encoding: 'utf8' });
        expect(result.stdout).toBe('');
    });
});

describe('a version for each clinic', () => {
    const versionParam = (id: string) => `/nalamdesk/sandbox/clinics/${id}/version`;
    const loseTheHost = (id: string) => {
        fs.rmSync(path.join(dir, 'srv'), { recursive: true });
        fs.rmSync(path.join(dir, 'run'), { recursive: true });
        fs.rmSync(path.join(dir, 'stubs', 'images'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'stubs', 's3-clinic'), id);
        fs.writeFileSync(path.join(dir, 'log'), '');
    };

    it('leaves a clinic on its version when the host moves to a newer one', () => {
        run('add', 'sunrise', 'Sunrise Clinic');
        hostSetting('SERVER_IMAGE', `${IMAGES}:v0.0.16`);
        release('0.0.16');
        expect(run('add', 'lotus', 'Lotus Clinic').status).toBe(0);
        expect(run('record-versions').status).toBe(0);
        expect(fs.readFileSync(versionFile('sunrise'), 'utf8')).toContain(`CLINIC_VERSION=0.0.15\nSERVER_IMAGE=${digest(`${IMAGES}:latest`)}`);
        expect(fs.readFileSync(versionFile('lotus'), 'utf8')).toContain(`CLINIC_VERSION=0.0.16\nSERVER_IMAGE=${digest(`${IMAGES}:v0.0.16`)}`);
    });

    it('restores a clinic with its recorded version, not the new host\'s', () => {
        run('add', 'sunrise', 'Sunrise Clinic');
        const recorded = fs.readFileSync(versionFile('sunrise'), 'utf8');
        loseTheHost('sunrise');
        hostSetting('SERVER_IMAGE', `${IMAGES}:v0.0.16`);
        release('0.0.16');

        expect(run('restore', 'sunrise').status).toBe(0);
        const image = digest(`${IMAGES}:latest`);
        expect(log()).toContain(`docker pull -q ${image}`);
        expect(log()).toMatch(new RegExp(`${image} import /run/secrets/backup.ndbackup`));
        expect(log()).not.toContain('put-parameter');
        expect(fs.readFileSync(versionFile('sunrise'), 'utf8')).toBe(recorded);
    });

    it('records the host\'s version when restoring a clinic that has none', () => {
        run('add', 'sunrise', 'Sunrise Clinic');
        fs.rmSync(param(versionParam('sunrise')));
        loseTheHost('sunrise');
        expect(run('restore', 'sunrise').status).toBe(0);
        expect(fs.readFileSync(param(versionParam('sunrise')), 'utf8')).toContain(digest(`${IMAGES}:latest`));
    });

    it('does not guess a version it cannot read', () => {
        run('add', 'sunrise', 'Sunrise Clinic');
        loseTheHost('sunrise');
        fs.writeFileSync(path.join(dir, 'stubs', 'ssm-down'), '');
        const result = run('restore', 'sunrise');
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain('ThrottlingException');
        expect(log()).not.toContain('docker run');
    });

    it('refuses a record that names another image or sets anything else', () => {
        run('add', 'sunrise', 'Sunrise Clinic');
        loseTheHost('sunrise');
        for (const record of [
            'CLINIC_VERSION=0.0.15\nSERVER_IMAGE=docker.io/someone/else:latest',
            `CLINIC_VERSION=0.0.15\nSERVER_IMAGE=${IMAGES}:v0.0.15\nCLINIC_MEMORY=8g`,
            `SERVER_IMAGE=${IMAGES}:v0.0.15`
        ]) {
            fs.writeFileSync(param(versionParam('sunrise')), record);
            const result = run('restore', 'sunrise');
            expect(result.status, record).not.toBe(0);
            expect(result.stderr).toContain('is not valid');
        }
        expect(log()).not.toContain('docker run');
    });

    describe('on a host from before records', () => {
        beforeEach(() => {
            run('add', 'sunrise', 'Sunrise Clinic');
            fs.rmSync(versionFile('sunrise'));
            fs.rmSync(param(versionParam('sunrise')));
            fs.writeFileSync(path.join(dir, 'log'), '');
            hostSetting('SERVER_IMAGE', `${IMAGES}:v0.0.16`);
        });

        it('records the image a clinic is running', () => {
            fs.writeFileSync(path.join(dir, 'stubs', 'running-ref'), `${IMAGES}:latest`);
            const result = run('record-versions', `${IMAGES}:v0.0.14`);
            expect(result.status).toBe(0);
            expect(result.stdout).toBe("Recorded 'sunrise' at 0.0.15.\n");
            expect(fs.readFileSync(versionFile('sunrise'), 'utf8')).toContain(digest(`${IMAGES}:latest`));
            expect(log()).not.toContain('systemctl');
        });

        it('records the image the host used before, for a stopped clinic', () => {
            expect(run('record-versions', `${IMAGES}:v0.0.14`).status).toBe(0);
            expect(fs.readFileSync(versionFile('sunrise'), 'utf8')).toContain(digest(`${IMAGES}:v0.0.14`));
        });

        it('keeps the name of an image that was built on the host', () => {
            const built = `${IMAGES}:commit-${'a'.repeat(40)}`;
            fs.writeFileSync(path.join(dir, 'stubs', 'running-ref'), built);
            fs.writeFileSync(path.join(dir, 'stubs', 'local-build'), '');
            expect(run('record-versions').status).toBe(0);
            expect(fs.readFileSync(versionFile('sunrise'), 'utf8')).toBe(`CLINIC_VERSION=0.0.15\nSERVER_IMAGE=${built}\n`);
        });

        it('gives an image the host built under a local name its commit\'s published name', () => {
            const commit = 'e'.repeat(40);
            fs.writeFileSync(path.join(dir, 'stubs', 'running-ref'), `nalamdesk-server:${commit}`);
            fs.writeFileSync(path.join(dir, 'stubs', 'local-build'), '');
            const result = run('record-versions');
            expect(result.stderr).toBe('');
            expect(result.status).toBe(0);
            expect(log()).toContain(`docker tag sha256:abc ${IMAGES}:commit-${commit}`);
            expect(fs.readFileSync(versionFile('sunrise'), 'utf8')).toBe(`CLINIC_VERSION=0.0.15\nSERVER_IMAGE=${IMAGES}:commit-${commit}\n`);
        });
    });

    describe('a test host\'s own image', () => {
        const own = `${IMAGES}:commit-${'b'.repeat(40)}`;
        beforeEach(() => {
            hostSetting('SERVER_IMAGE', own);
            fs.appendFileSync(path.join(dir, 'host.env'), 'SERVER_IMAGE_ARCHIVE=s3://assets/image.gz\n');
        });

        it('is loaded from the deploy\'s archive, not asked of a registry', () => {
            fs.writeFileSync(path.join(dir, 'stubs', 'archive-image'), `${own}\n`);
            expect(run('fetch-image', own).status).toBe(0);
            expect(log()).toContain('aws s3 cp s3://assets/image.gz -');
            expect(log()).toContain('docker load');
            expect(log()).not.toContain('docker pull');
        });

        it('is asked of a registry when it is another image', () => {
            expect(run('fetch-image', `${IMAGES}:v0.0.16`).status).toBe(0);
            expect(log()).toContain(`docker pull -q ${IMAGES}:v0.0.16`);
            expect(log()).not.toContain('aws s3 cp');
        });
    });

    it('takes up new settings without restarting Caddy', () => {
        run('add', 'sunrise', 'Sunrise Clinic');
        fs.writeFileSync(path.join(dir, 'log'), '');
        expect(run('caddy-refresh').status).toBe(0);
        expect(log()).toContain('docker exec nd-caddy caddy reload');
        expect(log()).not.toContain('docker rm');
        expect(log()).not.toContain('systemctl');
    });

    it('is read by the clinic\'s unit after the host\'s settings, and is required there', () => {
        const unit = fs.readFileSync(path.join(path.dirname(SCRIPT), 'nalamdesk-clinic@.service'), 'utf8');
        expect(unit.match(/^EnvironmentFile=.*$/gm)).toEqual([
            'EnvironmentFile=/etc/nalamdesk/host.env',
            'EnvironmentFile=/srv/nalamdesk/versions/%i.env'
        ]);
    });
});

describe('upgrading one clinic', () => {
    const NEW = `${IMAGES}:v0.0.16`;
    const disk = () => fs.readFileSync(path.join(dir, 'srv', 'disks', 'sunrise.img'), 'utf8');
    const srv = (...parts: string[]) => path.join(dir, 'srv', ...parts);
    const stub = (name: string, value = '') => fs.writeFileSync(path.join(dir, 'stubs', name), value);
    const record = () => fs.readFileSync(versionFile('sunrise'), 'utf8');
    const stored = () => fs.readFileSync(param('/nalamdesk/sandbox/clinics/sunrise/version'), 'utf8');
    let before: string;

    beforeEach(() => {
        fs.appendFileSync(path.join(dir, 'host.env'), `CLINIC_DISK=1M\nFSTAB=${dir}/fstab\nALERT_TOPIC_ARN=arn:aws:sns:ap-south-1:1:alerts\n`);
        fs.writeFileSync(path.join(dir, 'fstab'), '');
        expect(run('add', 'sunrise', 'Sunrise Clinic').status).toBe(0);
        expect(run('add', 'lotus', 'Lotus Clinic').status).toBe(0);
        fs.writeFileSync(srv('disks', 'sunrise.img'), 'patients\n');
        offer({ version: 'v0.0.14' }, { version: 'v0.0.16' });
        before = record();
        fs.mkdirSync(srv('clinics', 'sunrise', 'backups'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'log'), '');
    });

    const asBefore = () => {
        expect(disk()).toBe('patients\n');
        expect(record()).toBe(before);
        expect(`${stored()}\n`).toBe(before);
        expect(fs.existsSync(srv('upgrades', 'sunrise.state'))).toBe(false);
        expect(fs.existsSync(srv('upgrades', 'sunrise.img'))).toBe(false);
    };

    it('backs up, stops, copies, tries offline, and only then serves the new version', () => {
        const result = run('upgrade', 'sunrise', 'v0.0.16');
        expect(result.stderr).toBe('');
        expect(result.status).toBe(0);
        expect(result.stdout).toContain("Clinic 'sunrise' moved from 0.0.15 to 0.0.16.");
        expect(record()).toBe(`CLINIC_VERSION=0.0.16\nSERVER_IMAGE=${digest(NEW)}\n`);
        const steps = [
            'docker exec nd-sunrise nalamdesk-server backup', 's3://backups/clinics/sunrise/',
            'docker network disconnect nd-sunrise nd-caddy', 'systemctl stop nalamdesk-clinic@sunrise',
            'docker run -d --name nd-sunrise-check --network none', 'ssm put-parameter --name /nalamdesk/sandbox/clinics/sunrise/version',
            'systemctl start nalamdesk-clinic@sunrise', 'docker network connect nd-sunrise nd-caddy',
            'nalamdesk-server note-upgrade --from 0.0.15 --to 0.0.16 --outcome changed'
        ];
        const at = steps.map((step) => log().indexOf(step));
        expect(at.every((position) => position >= 0), String(at)).toBe(true);
        expect(at).toEqual([...at].sort((a, b) => a - b));
        // The old disk and version are kept, and the other clinic is not touched.
        expect(fs.readFileSync(srv('saved', 'sunrise.img'), 'utf8')).toBe('patients\n');
        expect(fs.readFileSync(srv('saved', 'sunrise.env'), 'utf8')).toBe(before);
        expect(fs.readFileSync(versionFile('lotus'), 'utf8')).toContain('CLINIC_VERSION=0.0.15');
        expect(log()).not.toMatch(/(stop|start|restart) nalamdesk-clinic@lotus|nd-lotus/);
        expect(log()).not.toContain('sns publish');
    });

    it.each([
        ['cannot open the data', 'broken-check'],
        ['stops answering once it serves', 'broken-live']
    ])('puts the old version and data back when the new one %s', (_what, how) => {
        stub(how, digest(NEW));
        const result = run('upgrade', 'sunrise', 'v0.0.16');
        expect(result.status).toBe(1);
        asBefore();
        expect(log()).toContain('docker network connect nd-sunrise nd-caddy');
        expect(log()).toContain('--outcome returned');
        expect(log()).toMatch(/aws sns publish .* is running 0\.0\.15 again/);
        expect(fs.existsSync(srv('saved', 'sunrise.img'))).toBe(false);
    });

    it('accepts "unknown" only from the releases that could not say their version', () => {
        stub('unnamed');
        const result = run('upgrade', 'sunrise', 'v0.0.16');
        expect(result.status).toBe(1);
        // 0.0.16 has to name itself; going back to 0.0.15 does not need it to.
        asBefore();
        expect(log()).toContain('--outcome returned');
    });

    it('can move a clinic that is down to a version that fixes it', () => {
        stub('down', digest(`${IMAGES}:latest`));
        const result = run('upgrade', 'sunrise', 'v0.0.16');
        expect(result.status).toBe(0);
        expect(result.stderr).toContain('is not answering');
        expect(record()).toContain('CLINIC_VERSION=0.0.16');
        expect(fs.readFileSync(srv('saved', 'sunrise.img'), 'utf8')).toBe('patients\n');
    });

    it('puts a clinic that was down back as it was, without waiting for it to answer', () => {
        stub('down', digest(`${IMAGES}:latest`));
        stub('broken-check', digest(NEW));
        expect(run('upgrade', 'sunrise', 'v0.0.16').status).toBe(1);
        asBefore();
        expect(log()).toContain('--outcome returned');
    });

    it('changes nothing when the clinic cannot be backed up', () => {
        stub('no-backup');
        const result = run('upgrade', 'sunrise', 'v0.0.16');
        expect(result.stderr).toContain('could not be backed up');
        expect(log()).not.toContain('systemctl stop');
        asBefore();
    });

    it('returns a clinic after the power is cut in the middle', () => {
        stub('power-cut');
        expect(run('upgrade', 'sunrise', 'v0.0.16').signal).toBe('SIGKILL');
        expect(disk()).toBe('patients\nmigrated\n');
        fs.rmSync(path.join(dir, 'stubs', 'power-cut'));

        // Until it is put back it does not start, and its half-changed data does not reach S3.
        expect(run('prepare', 'sunrise').stderr).toContain('was interrupted');
        fs.writeFileSync(path.join(dir, 'log'), '');
        expect(run('offsite').status).toBe(0);
        expect(log()).not.toContain('s3://backups/clinics/sunrise/');
        expect(run('upgrade', 'sunrise', 'v0.0.16').stderr).toContain('nalamdesk-host recover');

        expect(run('recover').status).toBe(0);
        asBefore();
        expect(run('prepare', 'sunrise').status).toBe(0);
        expect(log()).toContain('systemctl start nalamdesk-clinic@sunrise');
        expect(log()).toMatch(/aws sns publish .* was interrupted/);
    });

    it('keeps data written since, when cut off before the copy was made', () => {
        fs.mkdirSync(srv('upgrades'), { recursive: true });
        fs.writeFileSync(srv('upgrades', 'sunrise.state'), `PHASE=saving\n${before}`);
        fs.writeFileSync(srv('upgrades', 'sunrise.img.new'), 'half a copy');
        expect(run('recover').status).toBe(0);
        asBefore();
        expect(fs.existsSync(srv('upgrades', 'sunrise.img.new'))).toBe(false);
    });

    it('does one change at a time on a host', () => {
        fs.mkdirSync(path.join(dir, 'run'), { recursive: true });
        const result = spawnSync('flock', [path.join(dir, 'run', 'upgrade.lock'), 'bash', SCRIPT, 'upgrade', 'sunrise', 'v0.0.16'], { env, encoding: 'utf8' });
        expect(result.stderr).toContain('another version change is running');
        asBefore();
    });

    it('takes only real versions, and never an older one by upgrade', () => {
        for (const version of ['latest', 'v1', 'v0.0.16; reboot', 'docker.io/someone/else:v0.0.16']) {
            expect(run('upgrade', 'sunrise', version).stderr, version).toContain('not a version');
        }
        const older = run('upgrade', 'sunrise', 'v0.0.14');
        expect(older.stderr).toContain('older than');
        asBefore();
    });

    it('goes back on the current data when the old version can open it', () => {
        run('upgrade', 'sunrise', 'v0.0.16');
        fs.writeFileSync(srv('disks', 'sunrise.img'), 'patients\nand today\u0027s\n');
        const result = run('go-back', 'sunrise');
        expect(result.status).toBe(0);
        expect(record()).toBe(before);
        expect(disk()).toContain('and today');
    });

    it('stays put when the old version cannot open the data, unless told to lose changes', () => {
        run('upgrade', 'sunrise', 'v0.0.16');
        const upgraded = record();
        fs.writeFileSync(srv('disks', 'sunrise.img'), 'newer schema\n');
        stub('broken-check', digest(`${IMAGES}:latest`));
        expect(run('go-back', 'sunrise').status).toBe(1);
        expect(record()).toBe(upgraded);
        expect(disk()).toBe('newer schema\n');
        // The copy from before the upgrade is still there to go back to.
        expect(fs.readFileSync(srv('saved', 'sunrise.img'), 'utf8')).toBe('patients\n');

        fs.rmSync(path.join(dir, 'stubs', 'broken-check'));
        const result = run('go-back', 'sunrise', '--lose-changes');
        expect(result.status).toBe(0);
        expect(record()).toBe(before);
        expect(disk()).toBe('patients\nmigrated\n');
        expect(fs.readFileSync(srv('saved', 'sunrise.img'), 'utf8')).toBe('newer schema\n');
    });

    it('drops the saved copy after 7 days', () => {
        run('upgrade', 'sunrise', 'v0.0.16');
        const age = (days: number) => {
            const then = new Date(Date.now() - days * 86_400_000);
            fs.utimesSync(srv('saved', 'sunrise.img'), then, then);
        };
        age(6);
        run('offsite');
        expect(fs.existsSync(srv('saved', 'sunrise.img'))).toBe(true);
        age(8);
        run('offsite');
        expect(fs.readdirSync(srv('saved'))).toEqual([]);
        expect(run('go-back', 'sunrise').stderr).toContain('no earlier version');
    });
});

describe('a check that fails without saying why', () => {
    it('keeps how the server ended beside its log', () => {
        fs.appendFileSync(path.join(dir, 'host.env'), `CLINIC_DISK=1M\nFSTAB=${dir}/fstab\n`);
        fs.writeFileSync(path.join(dir, 'fstab'), '');
        expect(run('add', 'sunrise', 'Sunrise Clinic').status).toBe(0);
        offer({ version: 'v0.0.16' });
        fs.mkdirSync(path.join(dir, 'srv', 'clinics', 'sunrise', 'backups'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'stubs', 'broken-check'), digest(`${IMAGES}:v0.0.16`));
        fs.writeFileSync(path.join(dir, 'log'), '');
        expect(run('upgrade', 'sunrise', 'v0.0.16').status).toBe(1);
        expect(log()).toMatch(/docker inspect -f check failed: .*exit=.*oom=.* nd-sunrise-check/);
    });
});

describe('waiting for a new version to answer', () => {
    beforeEach(() => {
        fs.appendFileSync(path.join(dir, 'host.env'), `CLINIC_DISK=1M\nFSTAB=${dir}/fstab\n`);
        fs.writeFileSync(path.join(dir, 'fstab'), '');
        expect(run('add', 'sunrise', 'Sunrise Clinic').status).toBe(0);
        offer({ version: 'v0.0.16' });
        fs.mkdirSync(path.join(dir, 'srv', 'clinics', 'sunrise', 'backups'), { recursive: true });
        env['ANSWER_SECONDS'] = '10';
    });

    it('waits for a container that is created but not started yet', () => {
        fs.writeFileSync(path.join(dir, 'stubs', 'status'), 'created\n');
        fs.writeFileSync(path.join(dir, 'stubs', 'slow-start'), '');
        expect(run('upgrade', 'sunrise', 'v0.0.16').status).toBe(0);
    });

    it('stops waiting for a container that has exited', () => {
        fs.writeFileSync(path.join(dir, 'stubs', 'status'), 'exited\n');
        fs.writeFileSync(path.join(dir, 'stubs', 'broken-check'), digest(`${IMAGES}:v0.0.16`));
        const started = Date.now();
        expect(run('upgrade', 'sunrise', 'v0.0.16').status).toBe(1);
        expect(Date.now() - started).toBeLessThan(8000);
    });
});

describe('offered releases', () => {
    const NOW = '0.0.15';
    const version = (id: string) => fs.readFileSync(versionFile(id), 'utf8').match(/CLINIC_VERSION=(.*)/)![1];
    const srv = (...parts: string[]) => path.join(dir, 'srv', ...parts);

    beforeEach(() => {
        fs.appendFileSync(path.join(dir, 'host.env'), `CLINIC_DISK=1M\nFSTAB=${dir}/fstab\nALERT_TOPIC_ARN=arn:aws:sns:ap-south-1:1:alerts\nTEST_CLINICS="ours"\n`);
        fs.writeFileSync(path.join(dir, 'fstab'), '');
        for (const id of ['lotus', 'ours', 'sunrise']) expect(run('add', id, id).status).toBe(0);
        fs.writeFileSync(path.join(dir, 'log'), '');
    });

    it('offers a release to our test clinic first, then to everyone', () => {
        offer({ version: 'v0.0.16', audience: 'test' });
        expect(run('upgrade', 'sunrise', 'v0.0.16').stderr).toContain("not offered to 'sunrise'");
        expect(run('upgrade', 'ours', 'v0.0.16').status).toBe(0);
        offer({ version: 'v0.0.16' });
        expect(run('upgrade', 'sunrise', 'v0.0.16').status).toBe(0);
        // By the digest in the file, not by whatever the tag says today.
        expect(fs.readFileSync(versionFile('sunrise'), 'utf8')).toContain(`SERVER_IMAGE=${IMAGES}@sha256:${sha(`${IMAGES}:v0.0.16`)}`);
    });

    it('runs nothing unlisted on a host that stays', () => {
        offer({ version: 'v0.0.16' });
        for (const [want, why] of [['v0.0.17', 'not offered'], [`commit-${'a'.repeat(40)}`, 'only a test host'], [`${IMAGES}:latest`, 'only a test host']]) {
            expect(run('upgrade', 'sunrise', want!).stderr).toContain(why);
        }
        expect(log()).not.toContain('systemctl stop');
    });

    it('refuses an image that is not the release it is listed as', () => {
        offer({ version: 'v0.0.16', holds: '0.0.19' });
        expect(run('upgrade', 'sunrise', 'v0.0.16').stderr).toContain('holds 0.0.19');
        expect(log()).not.toContain('systemctl stop');
    });

    it('starts a new clinic on the newest release offered to everyone', () => {
        offer({ version: 'v0.0.16' }, { version: 'v0.0.17', audience: 'test' });
        expect(run('add', 'rose', 'Rose').status).toBe(0);
        expect(version('rose')).toBe('0.0.16');
    });

    it('does not guess when the offered releases cannot be read', () => {
        fs.writeFileSync(path.join(dir, 'stubs', 'releases-down'), '');
        for (const args of [['add', 'rose', 'Rose'], ['upgrade', 'sunrise', 'v0.0.16'], ['upgrade-overdue']]) {
            const result = run(...args);
            expect(result.status, args[0]).not.toBe(0);
            expect(result.stderr).toContain('cannot read the offered releases');
        }
    });

    it.each([
        ['a normal release after 30 days', { offeredDaysAgo: 31 }, true],
        ['not before that', { offeredDaysAgo: 29 }, false],
        ['a security fix after 7', { security: true, offeredDaysAgo: 8 }, true],
        ['not before that either', { security: true, offeredDaysAgo: 6 }, false],
        ['sooner when the fix says so', { security: true, deadlineDays: 2, offeredDaysAgo: 3 }, true]
    ])('upgrades at its deadline: %s', (_case, release, due) => {
        offer({ version: 'v0.0.16', ...release });
        expect(run('upgrade-overdue').status).toBe(0);
        for (const id of ['lotus', 'ours', 'sunrise']) expect(version(id)).toBe(due ? '0.0.16' : NOW);
    });

    it('gives a newer release its own days', () => {
        offer({ version: 'v0.0.16', security: true, offeredDaysAgo: 8 }, { version: 'v0.0.17', offeredDaysAgo: 1 });
        expect(run('upgrade-overdue').status).toBe(0);
        expect(version('sunrise')).toBe('0.0.16');
    });

    it('leaves a clinic alone after its deadline upgrade fails, until something changes', () => {
        offer({ version: 'v0.0.16', offeredDaysAgo: 31 });
        fs.writeFileSync(path.join(dir, 'stubs', 'broken-check'), `${IMAGES}@sha256:${sha(`${IMAGES}:v0.0.16`)}`);
        expect(run('upgrade-overdue').status).toBe(0);
        expect(version('sunrise')).toBe(NOW);
        expect(log()).toContain('will not be tried again');

        fs.writeFileSync(path.join(dir, 'log'), '');
        run('upgrade-overdue');
        expect(log()).not.toContain('systemctl stop');

        fs.rmSync(path.join(dir, 'stubs', 'broken-check'));
        expect(run('upgrade', 'sunrise', 'v0.0.16').status).toBe(0);
        expect(fs.existsSync(srv('failed', 'sunrise'))).toBe(false);
    });

    it('stops upgrading to a release that is withdrawn', () => {
        offer({ version: 'v0.0.16', offeredDaysAgo: 31 });
        offer();
        run('upgrade-overdue');
        expect(run('upgrade', 'sunrise', 'v0.0.16').stderr).toContain('not offered');
        expect(version('sunrise')).toBe(NOW);
    });
});

describe('what a clinic admin asks for', () => {
    const srv = (...parts: string[]) => path.join(dir, 'srv', ...parts);
    const requestFile = () => srv('clinics', 'sunrise', 'upgrade-request.json');
    const ask = (body: unknown) => fs.writeFileSync(requestFile(), typeof body === 'string' ? body : JSON.stringify(body));
    const at = (msFromNow = 0) => new Date(Date.now() + msFromNow).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const version = (id: string) => fs.readFileSync(versionFile(id), 'utf8').match(/CLINIC_VERSION=(.*)/)![1];
    const shown = (id: string) => JSON.parse(fs.readFileSync(path.join(dir, 'run', id, 'version.json'), 'utf8'));
    const stub = (name: string, value = '') => fs.writeFileSync(path.join(dir, 'stubs', name), value);
    const requests = () => {
        const result = run('requests');
        expect(result.status, result.stderr).toBe(0);
        return result;
    };

    beforeEach(() => {
        fs.appendFileSync(path.join(dir, 'host.env'), `CLINIC_DISK=1M\nFSTAB=${dir}/fstab\nALERT_TOPIC_ARN=arn:aws:sns:ap-south-1:1:alerts\nBUSY_WAIT=0\nRELEASES_MINUTES=0\n`);
        fs.writeFileSync(path.join(dir, 'fstab'), '');
        for (const id of ['lotus', 'sunrise']) expect(run('add', id, id).status).toBe(0);
        fs.mkdirSync(srv('clinics', 'sunrise', 'backups'), { recursive: true });
        offer({ version: 'v0.0.16', offeredDaysAgo: 1 });
        fs.writeFileSync(path.join(dir, 'log'), '');
    });

    it('tells each clinic what is offered to it, and by when', () => {
        offer({ version: 'v0.0.16', security: true, deadlineDays: 5 }, { version: 'v0.0.17' }, { version: 'v0.0.18', audience: 'test' });
        requests();
        const today = new Date().toISOString().slice(0, 10);
        const due = new Date(Date.parse(`${today}T00:00:00Z`) + 5 * 86_400_000).toISOString().replace('.000Z', 'Z');
        expect(shown('sunrise')).toEqual({
            current: '0.0.15', last: null,
            available: { version: '0.0.17', notes: 'Fixes', security: true, deadline: due }
        });
        expect(fs.statSync(path.join(dir, 'run', 'sunrise', 'version.json')).mode & 0o777).toBe(0o444);
    });

    it('reads the offered releases every ten minutes, not every minute', () => {
        hostSetting('RELEASES_MINUTES', '10');
        fs.rmSync(path.join(dir, 'run', 'releases.json'), { force: true });
        requests();
        requests();
        expect(log().match(/releases\/releases\.json/g)).toHaveLength(1);
    });

    it('says there is nothing when the clinic is up to date', () => {
        offer({ version: 'v0.0.15' });
        requests();
        expect(shown('sunrise').available).toBeNull();
    });

    it('upgrades only the clinic that asked, once, and says how it ended', () => {
        ask({ version: 'v0.0.16', at: at() });
        requests();
        expect(version('sunrise')).toBe('0.0.16');
        expect(version('lotus')).toBe('0.0.15');
        expect(log()).not.toContain('systemctl stop nalamdesk-clinic@lotus');
        expect(fs.existsSync(requestFile())).toBe(false);
        expect(shown('sunrise')).toMatchObject({ current: '0.0.16', available: null, last: { version: '0.0.16', outcome: 'changed' } });
    });

    it('waits for the chosen time', () => {
        ask({ version: 'v0.0.16', at: at(3_600_000) });
        requests();
        expect(version('sunrise')).toBe('0.0.15');
        expect(fs.existsSync(requestFile())).toBe(true);
        expect(log()).not.toContain('systemctl stop');
    });

    it('reports a version that would not start, with the clinic left as it was', () => {
        stub('broken-check', digest(`${IMAGES}:v0.0.16`));
        ask({ version: 'v0.0.16', at: at() });
        requests();
        expect(version('sunrise')).toBe('0.0.15');
        expect(shown('sunrise').last).toMatchObject({ version: '0.0.16', outcome: 'returned' });
        expect(fs.existsSync(requestFile())).toBe(false);
        expect(log()).toContain('aws sns publish');
    });

    it('reports one that stopped before anything changed', () => {
        stub('no-backup');
        ask({ version: 'v0.0.16', at: at() });
        requests();
        expect(shown('sunrise').last).toMatchObject({ version: '0.0.16', outcome: 'failed' });
        expect(log()).not.toContain('systemctl stop');
        expect(log()).toContain('aws sns publish');
    });

    it.each([
        ['a release that is not offered', { version: 'v0.0.17', at: '2026-01-01T00:00:00Z' }],
        ['an image of its own choosing', { version: `${IMAGES}:evil`, at: '2026-01-01T00:00:00Z' }],
        ['a shell command', { version: 'v0.0.16; touch /tmp/x', at: '2026-01-01T00:00:00Z' }],
        ['another clinic', { version: 'v0.0.16', at: '2026-01-01T00:00:00Z', clinic: 'lotus' }],
        ['a time that is not one', { version: 'v0.0.16', at: 'now' }],
        ['not JSON', 'upgrade please'],
        ['two requests', '{"version":"v0.0.16","at":"2026-01-01T00:00:00Z"} {}'],
        ['a very large file', JSON.stringify({ version: 'v0.0.16', at: '2026-01-01T00:00:00Z' }) + ' '.repeat(2000)]
    ])('ignores and removes %s', (_name, body) => {
        ask(body);
        requests();
        expect(version('sunrise')).toBe('0.0.15');
        expect(version('lotus')).toBe('0.0.15');
        expect(fs.existsSync(requestFile())).toBe(false);
        expect(log()).not.toContain('systemctl stop');
    });

    it('does not follow a link the container left in place of its request', () => {
        const target = path.join(dir, 'elsewhere.json');
        fs.writeFileSync(target, JSON.stringify({ version: 'v0.0.16', at: at() }));
        fs.symlinkSync(target, requestFile());
        requests();
        expect(version('sunrise')).toBe('0.0.15');
        expect(fs.existsSync(target)).toBe(true);
        expect(() => fs.lstatSync(requestFile())).toThrow();
    });

    it('does not hang on a pipe left in place of its request', () => {
        execFileSync('mkfifo', [requestFile()]);
        requests();
        expect(version('sunrise')).toBe('0.0.15');
    });

    it('does not take a clinic back to an older release', () => {
        offer({ version: 'v0.0.14', offeredDaysAgo: 1 });
        ask({ version: 'v0.0.14', at: at() });
        requests();
        expect(version('sunrise')).toBe('0.0.15');
        expect(log()).not.toContain('systemctl stop');
    });
});

describe('the public demo', () => {
    const secretFile = () => path.join(dir, 'demo-secret');
    const caddyfile = () => fs.readFileSync(path.join(dir, 'caddy', 'Caddyfile'), 'utf8');
    const secretParam = '/nalamdesk/sandbox/clinics/demo/origin-secret';

    beforeEach(() => {
        env.PUBLIC_DEMO = 'demo';
        env.DEMO_SECRET_FILE = secretFile();
    });

    it('serves only requests that came through CloudFront, on a network with no way out', () => {
        expect(run('demo-setup').status).toBe(0);
        const secret = fs.readFileSync(secretFile(), 'utf8');
        expect(secret).toMatch(/^[0-9a-f]{64}$/);
        expect(fs.readFileSync(param(secretParam), 'utf8')).toBe(secret);
        expect(caddyfile()).toContain(`demo.clinics-sandbox.example.in {\n\t@cloudfront header X-Origin-Verify ${secret}\n`);
        expect(caddyfile()).toContain('respond 403');
        expect(caddyfile()).toContain('reverse_proxy nd-demo:3000');
        expect(log()).toContain('docker network create --internal nd-demo');
        expect(log()).toContain('systemctl restart nalamdesk-demo.service');
        expect(log()).toContain('systemctl enable --now nalamdesk-demo-reset.timer');
    });

    it('keeps the secret a rebuilt host finds, so CloudFront still gets in', () => {
        fs.writeFileSync(param(secretParam), 'abc123');
        expect(run('demo-setup').status).toBe(0);
        expect(caddyfile()).toContain('X-Origin-Verify abc123');
        expect(log()).not.toContain('ssm put-parameter');
    });

    it('is not a clinic: nothing to back up, and its name is taken', () => {
        run('demo-setup');
        expect(run('list').stdout).toBe('');
        const add = run('add', 'demo', 'Someone');
        expect(add.status).not.toBe(0);
        expect(add.stderr).toContain('public demo');
    });

    it('is not served at all without PUBLIC_DEMO', () => {
        fs.writeFileSync(secretFile(), 'abc123');
        env.PUBLIC_DEMO = '';
        expect(run('caddy-prepare').status).toBe(0);
        expect(caddyfile()).not.toContain('X-Origin-Verify');
    });
});
