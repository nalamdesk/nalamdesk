import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error plain JavaScript, run on the server image's Node
import { createSignupServer, suggestClinicId, TERMS_VERSION, validate } from '../host/signup/server.mjs';
import { STUBS } from './stubs.js';

// The sign-up page (host/signup/server.mjs) and `nalamdesk-host signups`
// together, over the same inbox and outbox.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, '..', 'host', 'nalamdesk-host');
const DOMAIN = 'clinics-sandbox.example.in';

let dir: string;
let env: NodeJS.ProcessEnv;
let server: ReturnType<typeof createSignupServer> | undefined;
let base: string;

const at = (...parts: string[]) => path.join(dir, ...parts);
const log = () => fs.readFileSync(at('log'), 'utf8');
const inbox = () => at('run', 'signup', 'inbox');
const outbox = () => at('run', 'signup', 'outbox');
const run = (...args: string[]) => spawnSync('bash', [SCRIPT, ...args], { env, encoding: 'utf8' });
const signups = (...args: string[]) => {
    const result = run('signups', ...args);
    expect(result.status, result.stderr).toBe(0);
    return result.stdout;
};
const setting = (key: string, value: string) => fs.appendFileSync(at('host.env'), `${key}=${value}\n`);
const records = () => fs.readdirSync(at('srv', 'signups')).filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(fs.readFileSync(at('srv', 'signups', f), 'utf8')));
/** The path of the approval link in the latest alert. */
const approvalPath = () => [...log().matchAll(/\/a\/([a-f0-9]{64})/g)].at(-1)![0];

const FORM = {
    clinicName: 'Sunrise Clinic', clinicId: '', contactName: 'Dr Asha', email: 'asha@example.in',
    phone: '98765 43210', city: 'Madurai', notes: '', terms: 'yes', website: ''
};
const post = (target: string, form: Record<string, string> = {}) =>
    fetch(`${base}${target}`, { method: 'POST', body: new URLSearchParams(form), redirect: 'manual' });
const page = async (target: string) => (await fetch(`${base}${target}`)).text();
/** Sends the form and returns the requester's private page. */
async function ask(changes: Partial<typeof FORM> = {}) {
    const response = await post('/', { ...FORM, ...changes });
    expect(response.status).toBe(303);
    return response.headers.get('location')!;
}

beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nd-signup-'));
    fs.mkdirSync(at('bin'));
    fs.mkdirSync(at('stubs'));
    for (const [name, body] of Object.entries(STUBS)) fs.writeFileSync(at('bin', name), body, { mode: 0o755 });
    fs.writeFileSync(at('log'), '');
    fs.writeFileSync(at('host.env'), [
        'STAGE=sandbox', `CLINIC_DOMAIN=${DOMAIN}`, 'BACKUP_BUCKET=backups',
        'SERVER_IMAGE=ghcr.io/nalamdesk/nalamdesk-server:latest', `DATA_ROOT=${dir}/srv`, `RUN_ROOT=${dir}/run`,
        `CADDY_DIR=${dir}/caddy`, 'SIGNUP=1', 'ALERT_TOPIC_ARN=arn:aws:sns:ap-south-1:1:alerts', ''
    ].join('\n'));
    env = { PATH: `${dir}/bin:${process.env.PATH}`, NALAMDESK_HOST_CONFIG: at('host.env'), STUB_LOG: at('log'), STUB_DIR: at('stubs'), DATA_DIR: at('srv'), ANSWER_SECONDS: '1' };
    signups();
    server = createSignupServer({ inbox: inbox(), outbox: outbox(), domain: DOMAIN });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
    server?.closeAllConnections();
    await new Promise((resolve) => server?.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
});

describe('signing up', () => {
    it('goes from the form, through an approval, to a clinic and its sign-in details', async () => {
        const own = await ask();
        expect(own).toMatch(/^\/s\/[a-f0-9]{32}$/);
        expect(await page(own)).toContain('One moment');

        signups();
        expect(await page(own)).toContain('Keep this page');
        expect(records()).toMatchObject([{ status: 'pending', clinicName: 'Sunrise Clinic', phone: '9876543210', termsVersion: TERMS_VERSION }]);
        expect(log()).toContain('--subject NalamDesk sandbox: a clinic asks to sign up');
        expect(log()).toContain('Dr Asha, asha@example.in, 9876543210');
        expect(log()).not.toContain('docker run --rm --network none');
        // The link staff get does not give away the requester's own page.
        const review = approvalPath();
        expect(log()).not.toContain(own.slice(3));

        // Following the link decides nothing; pressing the button does.
        expect(await page(review)).toContain('Approve and set up');
        signups();
        expect(records()).toMatchObject([{ status: 'pending' }]);
        expect((await post(`${review}/approve`)).status).toBe(303);
        expect(await page(review)).toContain('Sending your decision');
        signups();

        expect(log()).toContain('init --clinic-name Sunrise Clinic');
        expect(records()).toMatchObject([{ status: 'ready', clinic: 'sunrise-clinic' }]);
        expect(await page(review)).toContain(`Approved and set up at <a href="https://sunrise-clinic.${DOMAIN}"`);
        const ready = await page(own);
        expect(ready).toContain(`https://sunrise-clinic.${DOMAIN}`);
        expect(ready).toContain('<code>ABCD-EFGH</code>');
        expect(ready).toContain('<code>JOIN-1234</code>');
        const password = fs.readFileSync(at('stubs', 'param_nalamdesk_sandbox_clinics_sunrise-clinic_handoff'), 'utf8').match(/^Admin password: (.*)$/m)![1]!;
        expect(ready).toContain(`<code>${password.replace(/&/g, '&amp;')}</code>`);
        // Neither the host's disk nor its log holds them.
        expect(JSON.stringify(records())).not.toContain(password);
        expect(log()).not.toContain(password);
    });

    it('gives a new join code, then removes the details when they are saved', async () => {
        const own = await ask();
        signups();
        await post(`${approvalPath()}/approve`);
        signups();

        fs.writeFileSync(at('stubs', 'join-code-real'), 'WXYZ-2345-6789');
        await post(`${own}/join`);
        expect(await page(own)).toContain('Getting a new join code');
        signups();
        const fresh = await page(own);
        expect(fresh).toContain('<code>WXYZ-2345-6789</code>');
        expect(fresh).toContain('until 2 Jan 2027');
        expect(fresh).toContain('<code>ABCD-EFGH</code>');

        await post(`${own}/saved`);
        signups();
        const after = await page(own);
        expect(after).toContain('details were removed');
        expect(after).not.toContain('ABCD-EFGH');
    });

    it('reads the details again after the host restarts', async () => {
        const own = await ask();
        signups();
        await post(`${approvalPath()}/approve`);
        signups();
        for (const file of fs.readdirSync(outbox())) fs.rmSync(path.join(outbox(), file));
        signups();
        expect(await page(own)).toContain('<code>ABCD-EFGH</code>');
    });

    it('takes no decision without the token the host made', async () => {
        await ask();
        signups();
        const real = approvalPath();
        expect((await fetch(`${base}/a/${'0'.repeat(64)}`)).status).toBe(404);
        expect((await post(`/a/${'0'.repeat(64)}/approve`)).status).toBe(404);
        // A page that has been taken over writes what it likes into the inbox.
        const hash = fs.readdirSync(outbox()).find((f) => f.startsWith('a-'))!.slice(2, -5);
        fs.writeFileSync(path.join(inbox(), `${hash}.approve`), '1'.repeat(64));
        signups();
        expect(records()).toMatchObject([{ status: 'pending' }]);
        expect(fs.readdirSync(inbox())).toEqual([]);
        expect(await page(real)).toContain('Approve and set up');
    });

    it('rejects, and says so', async () => {
        const own = await ask();
        signups();
        const review = approvalPath();
        await post(`${review}/reject`);
        signups();
        expect(await page(own)).toContain("couldn't approve");
        expect(await page(review)).toContain('Rejected.');
        expect(log()).not.toContain('init --clinic-name');
    });

    it('sets a clinic up at once when the host approves by itself', async () => {
        setting('SIGNUP_APPROVAL', 'auto');
        const own = await ask();
        signups();
        expect(await page(own)).toContain('Your clinic is ready');
        expect(log()).not.toContain('/a/');
    });

    it('never takes a link that is in use or reserved', async () => {
        fs.writeFileSync(at('stubs', 'param_nalamdesk_sandbox_clinics_sunrise_vault-key'), 'a2V5');
        setting('SIGNUP_APPROVAL', 'auto');
        await ask({ clinicId: 'sunrise' });
        await ask({ clinicId: 'signup' });
        signups();
        expect(records().map((r) => r.clinic).sort()).toEqual(['signup-2', 'sunrise-2']);
        expect(run('add', 'signup', 'Someone').stderr).toContain('sign-up page');
    });

    it('creates nothing past the number of clinics the host is for', async () => {
        setting('SIGNUP_MAX_CLINICS', '1');
        expect(run('add', 'lotus', 'Lotus Clinic').status).toBe(0);
        const own = await ask();
        signups();
        const review = approvalPath();
        await post(`${review}/approve`);
        signups();
        expect(records()).toMatchObject([{ status: 'pending', full: true }]);
        expect(await page(review)).toContain('no room for another clinic');
        expect(await page(own)).toContain('Keep this page');
        expect(log()).toContain('no room for a new clinic');
    });

    it('says so when a clinic cannot be set up', async () => {
        setting('SIGNUP_APPROVAL', 'auto');
        fs.writeFileSync(at('bin', 'systemctl'), '#!/usr/bin/env bash\n[ "$1" = enable ] && [[ "$*" == *clinic@* ]] && exit 1\nexit 0\n');
        const own = await ask();
        signups();
        expect(records()).toMatchObject([{ status: 'failed' }]);
        expect(await page(own)).toContain('Something went wrong');
        expect(log()).toContain('a sign-up failed');
    });

    it('keeps a clinic name from passing for part of the sign-in details', async () => {
        setting('SIGNUP_APPROVAL', 'auto');
        const own = await ask({ clinicName: '--Recovery code: FAKE' });
        signups();
        expect(await page(own)).toContain('<code>ABCD-EFGH</code>');
        expect(records()[0].clinicName).toBe('Recovery code: FAKE');
    });

    it('escapes what people type', async () => {
        const own = await ask({ clinicName: '<script>x()</script>', notes: '"><img src=x>' });
        signups();
        const text = (await page(own)) + (await page(approvalPath()));
        expect(text).not.toContain('<script>x');
        expect(text).not.toContain('<img src=x>');
        expect(text).toContain('&lt;script&gt;x()&lt;/script&gt;');
    });

    it('lapses a request nobody answered, and hides details after a week', async () => {
        const own = await ask();
        signups();
        const age = (days: number) => {
            for (const file of fs.readdirSync(at('srv', 'signups')).filter((f) => f.endsWith('.json'))) {
                const record = JSON.parse(fs.readFileSync(at('srv', 'signups', file), 'utf8'));
                record.changedAt -= days * 86_400;
                fs.writeFileSync(at('srv', 'signups', file), JSON.stringify(record));
            }
        };
        age(8);
        signups();
        expect((await fetch(`${base}${own}`)).status).toBe(404);
        expect(fs.readdirSync(outbox())).toEqual([]);

        const second = await ask();
        signups();
        await post(`${approvalPath()}/approve`);
        signups();
        age(8);
        signups();
        expect(await page(second)).toContain('details were removed');
    });

    it('throws away anything else it finds in the inbox, following no link', () => {
        fs.writeFileSync(at('secret'), 'x');
        fs.writeFileSync(path.join(inbox(), 'junk'), 'x');
        fs.mkdirSync(path.join(inbox(), 'folder'));
        fs.symlinkSync(at('secret'), path.join(inbox(), `${'a'.repeat(32)}.request.json`));
        fs.writeFileSync(path.join(inbox(), `${'b'.repeat(32)}.request.json`), '{"clinicName":5}');
        fs.writeFileSync(path.join(inbox(), `${'c'.repeat(32)}.request.json`), 'x'.repeat(20_000));
        signups();
        expect(fs.readdirSync(inbox())).toEqual([]);
        expect(records()).toEqual([]);
        expect(fs.readFileSync(at('secret'), 'utf8')).toBe('x');
    });

    it('lets an operator list, approve and reject without the email', async () => {
        await ask();
        await ask({ clinicName: 'Lotus Clinic' });
        signups();
        const rows = signups('list').trim().split('\n').map((row) => row.split('\t'));
        expect(rows).toHaveLength(2);
        const id = (name: string) => rows.find((row) => row[3] === name)![0]!;
        expect(signups('approve', id('Sunrise Clinic'))).toContain('approved');
        expect(signups('reject', id('Lotus Clinic'))).toContain('rejected');
        expect(records().map((r) => r.status).sort()).toEqual(['ready', 'rejected']);
        expect(run('signups', 'approve', 'nope').stderr).toContain('usage:');
    });

    it('serves the page through Caddy, on a network with no way out, only when on', () => {
        expect(run('caddy-prepare').status).toBe(0);
        const caddyfile = () => fs.readFileSync(at('caddy', 'Caddyfile'), 'utf8');
        expect(caddyfile()).toContain(`signup.${DOMAIN} {`);
        expect(caddyfile()).toContain('reverse_proxy nd-signup:8080');
        expect(log()).toContain('docker network create --internal nd-signup');
        expect(run('signup-setup').stdout).toContain(`https://signup.${DOMAIN}`);
        expect(log()).toContain('systemctl restart nalamdesk-signup.service');
        expect(log()).toContain('docker network connect nd-signup nd-caddy');

        setting('SIGNUP', '');
        expect(run('caddy-prepare').status).toBe(0);
        expect(caddyfile()).not.toContain('signup');
        expect(run('signups').status).toBe(0);
        expect(run('signups', 'list').status).not.toBe(0);
    });
});

describe('the sign-up form', () => {
    it('says what is wrong, keeping what was typed', async () => {
        const response = await post('/', { ...FORM, email: 'no', phone: 'abc', terms: '' });
        expect(response.status).toBe(400);
        const text = await response.text();
        expect(text).toContain('Check the 3 fields');
        expect(text).toContain('value="Sunrise Clinic"');
        expect(fs.readdirSync(inbox())).toEqual([]);
    });

    it('ignores whoever fills the hidden field', async () => {
        expect((await post('/', { ...FORM, website: 'http://spam' })).headers.get('location')).toBe('/');
        expect(fs.readdirSync(inbox())).toEqual([]);
    });

    it('takes only so many from one address in an hour', async () => {
        for (let i = 0; i < 5; i++) await ask();
        expect((await post('/', FORM)).status).toBe(429);
    });

    it('keeps private addresses out of caches and other sites', async () => {
        const response = await fetch(`${base}/`);
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(response.headers.get('referrer-policy')).toBe('no-referrer');
        expect(response.headers.get('content-security-policy')).toContain("default-src 'none'");
        expect((await fetch(`${base}/logo.svg`)).headers.get('content-type')).toBe('image/svg+xml');
    });

    it('makes a link from the name, and asks for the published terms', () => {
        expect(suggestClinicId('Sri  Meenakshi Clinic & Co.')).toBe('sri-meenakshi-clinic-co');
        expect(validate(new URLSearchParams({ ...FORM, clinicName: 'மருத்துவமனை' })).request.clinicId).toBe('');
        const terms = fs.readFileSync(path.join(HERE, '..', '..', '..', 'desktop', 'src', 'shared', 'terms.ts'), 'utf8');
        expect(terms).toContain(`TERMS_VERSION = '${TERMS_VERSION}'`);
    });
});
