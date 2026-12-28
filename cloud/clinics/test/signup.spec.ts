import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createServer, type Server } from 'node:http';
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
/** Stands in for Cloudflare's check: the token "human" passes. */
let verify: Server;
let checks: URLSearchParams[];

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
    // The host trying a secret key with Cloudflare.
    fs.writeFileSync(at('bin', 'curl'), `#!/usr/bin/env bash
secret=$(cat)
echo "curl $*" >> "$STUB_LOG"
[ -f "$STUB_DIR/curl-down" ] && exit 6
[ -f "$STUB_DIR/curl-answer" ] && exec /bin/cat "$STUB_DIR/curl-answer"
case "$secret" in wrong*) code=invalid-input-secret ;; *) code=invalid-input-response ;; esac
printf '{"success":false,"error-codes":["%s"]}' "$code"
`, { mode: 0o755 });
    fs.writeFileSync(at('log'), '');
    fs.writeFileSync(at('host.env'), [
        'STAGE=sandbox', `CLINIC_DOMAIN=${DOMAIN}`, 'BACKUP_BUCKET=backups',
        'SERVER_IMAGE=ghcr.io/nalamdesk/nalamdesk-server:latest', `DATA_ROOT=${dir}/srv`, `RUN_ROOT=${dir}/run`,
        `CADDY_DIR=${dir}/caddy`, 'SIGNUP=1', 'ALERT_TOPIC_ARN=arn:aws:sns:ap-south-1:1:alerts', ''
    ].join('\n'));
    env = { PATH: `${dir}/bin:${process.env.PATH}`, NALAMDESK_HOST_CONFIG: at('host.env'), STUB_LOG: at('log'), STUB_DIR: at('stubs'), DATA_DIR: at('srv'), ANSWER_SECONDS: '1' };
    signups();
    checks = [];
    verify = createServer((request, response) => {
        let body = '';
        request.on('data', (chunk) => { body += chunk; });
        request.on('end', () => {
            const form = new URLSearchParams(body);
            checks.push(form);
            const token = form.get('response');
            const hostname = token === 'elsewhere' ? 'other.example.in' : `signup.${DOMAIN}`;
            response.end(JSON.stringify({ success: token !== 'robot', hostname, action: 'signup' }));
        });
    });
    await new Promise<void>((resolve) => verify.listen(0, '127.0.0.1', resolve));
    server = createSignupServer({ inbox: inbox(), outbox: outbox(), domain: DOMAIN, verifyUrl: `http://127.0.0.1:${(verify.address() as AddressInfo).port}/verify` });
    // `signups` runs the host's script synchronously, which stops this process's
    // timers. Once it ran past Node's 5 s idle timeout, a server would close a
    // connection just as the next request reused it (ECONNRESET). So neither
    // server here gives up on an idle one; both are closed after each test.
    verify.keepAliveTimeout = 0;
    server.keepAliveTimeout = 0;
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
    server?.closeAllConnections();
    await new Promise((resolve) => server?.close(resolve));
    verify.closeAllConnections();
    await new Promise((resolve) => verify.close(resolve));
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
        const ready = await page(own);
        expect(ready).toContain('Your clinic is ready');
        // The sign-in details stay open: every link to the clinic opens a new tab.
        const clinicLinks = ready.match(new RegExp(`<a [^>]*href="https://[a-z0-9-]+\\.${DOMAIN.replaceAll('.', '\\.')}"[^>]*>`, 'g')) ?? [];
        expect(clinicLinks.length).toBeGreaterThan(0);
        for (const link of clinicLinks) expect(link).toContain('target="_blank" rel="noopener noreferrer"');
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

    it('lets staff clear many waiting requests at once, from one link', async () => {
        await ask();
        signups();
        const first = approvalPath();
        expect(await page(first)).not.toContain('waiting requests');
        const own = await ask({ clinicName: 'Junk One', email: 'one@example.in' });
        signups();
        await ask({ clinicName: 'Junk Two', email: 'two@example.in' });
        signups();
        expect(await page(first)).toContain('See all 3 waiting requests');

        const list = await page(`${first}/waiting`);
        const ticks = new Map([...list.matchAll(/value="([a-f0-9]{64})" checked><span><strong>([^<]*)</g)].map((m) => [m[2]!, m[1]!]));
        expect([...ticks.keys()].sort()).toEqual(['Junk One', 'Junk Two', 'Sunrise Clinic']);
        const body = new URLSearchParams([['request', ticks.get('Junk One')!], ['request', ticks.get('Junk Two')!], ['request', 'nonsense']]);
        expect((await fetch(`${base}${first}/waiting`, { method: 'POST', body, redirect: 'manual' })).status).toBe(303);
        expect(await page(`${first}/waiting`)).toContain('Rejecting');
        signups();

        expect(records().map((r) => [r.clinicName, r.status]).sort()).toEqual([['Junk One', 'rejected'], ['Junk Two', 'rejected'], ['Sunrise Clinic', 'pending']]);
        expect(await page(own)).toContain("couldn't approve");
        expect(await page(first)).toContain('Approve and set up');
        expect(fs.readdirSync(inbox())).toEqual([]);
    });

    it('rejects nothing in bulk without the token the host made', async () => {
        await ask();
        signups();
        const hash = fs.readdirSync(outbox()).find((f) => f.startsWith('a-'))!.slice(2, -5);
        expect((await fetch(`${base}/a/${'0'.repeat(64)}/waiting`)).status).toBe(404);
        fs.writeFileSync(path.join(inbox(), `${hash}.reject-many`), `${'1'.repeat(64)}\n${hash}`);
        signups();
        expect(records()).toMatchObject([{ status: 'pending' }]);
        expect(fs.readdirSync(inbox())).toEqual([]);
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

        expect(caddyfile()).toContain('key {remote_host}');
        expect(caddyfile()).toContain('http://nd-caddy:8081 {');

        setting('SIGNUP', '');
        expect(run('caddy-prepare').status).toBe(0);
        expect(caddyfile()).not.toContain('signup');
        expect(caddyfile()).not.toContain('8081');
        expect(run('signups').status).toBe(0);
        expect(run('signups', 'list').status).not.toBe(0);
    });

    it('answers only through CloudFront when it shares the public demo\'s', () => {
        setting('PUBLIC_DEMO', 'demo');
        setting('DEMO_SECRET_FILE', at('demo-secret'));
        fs.writeFileSync(at('demo-secret'), 'sssh');
        expect(run('caddy-prepare').status).toBe(0);
        const caddyfile = fs.readFileSync(at('caddy', 'Caddyfile'), 'utf8');
        expect(caddyfile).not.toContain(`signup.${DOMAIN}`);
        expect(caddyfile).toContain('\t@signup {\n\t\theader X-Origin-Verify sssh\n\t\theader X-Nalamdesk-Site signup\n\t}\n');
        // Told apart, and limited, by the visitor CloudFront names, not by CloudFront's own address.
        expect(caddyfile).toContain('key {http.request.header.X-Nalamdesk-Viewer}');
        expect(caddyfile).toContain('header_up X-Forwarded-For {http.request.header.X-Nalamdesk-Viewer}');
        expect(caddyfile.indexOf('handle @signup')).toBeLessThan(caddyfile.indexOf('handle @cloudfront'));
    });
});

describe('early access', () => {
    it('stops taking requests when the host has no room, and starts again when there is', async () => {
        setting('SIGNUP_MAX_CLINICS', '1');
        expect(await page('/')).toContain('Set up your clinic');
        expect(run('add', 'lotus', 'Lotus Clinic').status).toBe(0);
        signups();
        const full = await page('/');
        expect(full).toContain('Early access is full');
        expect(full).not.toContain('<form');
        expect((await post('/', FORM)).status).toBe(409);
        expect(fs.readdirSync(inbox())).toEqual([]);

        setting('SIGNUP_MAX_CLINICS', '2');
        signups();
        expect(await page('/')).toContain('Set up your clinic');
    });

    it('says on the sandbox that real patient records do not belong there', async () => {
        const notice = 'do not enter real patient information';
        expect(await page('/')).not.toContain(notice);
        const beta = createSignupServer({ inbox: inbox(), outbox: outbox(), domain: DOMAIN, beta: true });
        await new Promise<void>((resolve) => beta.listen(0, '127.0.0.1', resolve));
        const form = await (await fetch(`http://127.0.0.1:${(beta.address() as AddressInfo).port}/`)).text();
        beta.closeAllConnections();
        await new Promise((resolve) => beta.close(resolve));
        expect(form).toContain(notice);
    });
});

describe('where the host offers sealed records', () => {
    const INVITE = 'A'.repeat(22);
    const setupLink = `https://sealed.${DOMAIN}/app.html?invite=${INVITE}#organisation=Sunrise%20Clinic&name=Dr%20Asha`;

    // The page as the service file starts it then, and the host as it is set up.
    beforeEach(async () => {
        setting('SEALED', '1');
        server!.closeAllConnections();
        await new Promise((resolve) => server!.close(resolve));
        server = createSignupServer({ inbox: inbox(), outbox: outbox(), domain: DOMAIN, sealed: true });
        server.keepAliveTimeout = 0;
        await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    async function approved() {
        const own = await ask();
        signups();
        await post(`${approvalPath()}/approve`);
        signups();
        return own;
    }
    const age = (days: number) => {
        for (const file of fs.readdirSync(at('srv', 'signups')).filter((f) => f.endsWith('.json'))) {
            const record = JSON.parse(fs.readFileSync(at('srv', 'signups', file), 'utf8'));
            record.changedAt -= days * 86_400;
            fs.writeFileSync(at('srv', 'signups', file), JSON.stringify(record));
        }
    };

    it('asks about an organisation, and says what NalamDesk cannot do with its records', async () => {
        const form = await page('/');
        expect(form).toContain('Set up your organisation');
        expect(form).toContain('holds no key to open them');
        expect(form).toContain('nobody can open them, including us');
        expect(form).not.toContain('name="clinicId"');
    });

    it('gives a link that sets the organisation up, and makes no server or password', async () => {
        // A link asked for by hand is dropped: an organisation has none of its own.
        expect(validate(new URLSearchParams({ ...FORM, clinicId: 'lotus' }), true).request.clinicId).toBe('');
        const own = await approved();
        expect(log()).toContain('--subject NalamDesk sandbox: an organisation asks to sign up');
        expect(log()).not.toContain('init --clinic-name');
        expect(records()).toMatchObject([{ status: 'ready', invite: INVITE }]);
        const ready = await page(own);
        expect(ready).toContain(`href="${setupLink.replace('&', '&amp;')}"`);
        expect(ready).not.toContain('Join code');
        expect(ready).not.toContain('Password');
        expect(await page(approvalPath())).toContain('The setup link is on their page');

        // Kept by the host, so that the page still has it after a restart.
        for (const file of fs.readdirSync(outbox())) fs.rmSync(path.join(outbox(), file));
        signups();
        expect(await page(own)).toContain(setupLink.replace('&', '&amp;'));

        await post(`${own}/saved`);
        signups();
        const after = await page(own);
        expect(after).toContain('setup link was removed');
        expect(after).not.toContain(INVITE);
        expect(records()[0]).not.toHaveProperty('invite');
        // They have it, so it goes on working.
        expect(log()).not.toContain('--cancel');
    });

    it('cancels a link nobody used when it leaves the page', async () => {
        const own = await approved();
        age(8);
        signups();
        expect(log()).toContain(`invite.js --cancel ${INVITE}`);
        expect(await page(own)).not.toContain(INVITE);
        expect(records()[0]).not.toHaveProperty('invite');
    });

    it('takes no more once organisations and unused links fill the host', async () => {
        setting('SIGNUP_MAX_SEALED', '2');
        fs.mkdirSync(at('srv', 'sealed', 'data', '.organisations'), { recursive: true });
        fs.writeFileSync(at('srv', 'sealed', 'data', '.organisations', '100000000000'), 'clinic-a');
        signups();
        expect(await page('/')).toContain('Set up your organisation');
        await approved();
        signups();
        expect(await page('/')).toContain('Early access is full');
    });
});

describe('the CAPTCHA', () => {
    const KEYS = 'param_nalamdesk_sandbox_clinics_signup_turnstile';
    /** The host looks every few minutes; this makes it look now. */
    const lookAgain = () => {
        fs.rmSync(at('run', 'signup', 'turnstile-checked'), { force: true });
        signups();
    };
    const turnOn = (value = 'site-key-0123456789 secret-key-0123456789') => {
        fs.writeFileSync(at('stubs', KEYS), value);
        lookAgain();
    };

    it('is off until there are keys', async () => {
        const response = await fetch(`${base}/`);
        expect(await response.text()).not.toContain('challenges.cloudflare.com');
        expect(response.headers.get('content-security-policy')).not.toContain('cloudflare');
        await ask();
        expect(checks).toEqual([]);
    });

    it('is shown, and required, once there are', async () => {
        turnOn();
        const response = await fetch(`${base}/`);
        const form = await response.text();
        expect(form).toContain('data-sitekey="site-key-0123456789"');
        expect(form).not.toContain('secret-key');
        expect(form).toContain('https://challenges.cloudflare.com/turnstile/v0/api.js');
        expect(response.headers.get('content-security-policy')).toContain("script-src 'self' https://challenges.cloudflare.com;");
        expect(response.headers.get('referrer-policy')).toBe('strict-origin');
        // The secret never shows in the host's process list or log.
        expect(log()).not.toContain('secret-key');

        const without = await post('/', FORM);
        expect(without.status).toBe(400);
        expect(await without.text()).toContain('not a robot');
        expect((await post('/', { ...FORM, 'cf-turnstile-response': 'robot' })).status).toBe(400);
        // Solved, but on another of the widget's hostnames.
        expect((await post('/', { ...FORM, 'cf-turnstile-response': 'elsewhere' })).status).toBe(400);
        expect(fs.readdirSync(inbox())).toEqual([]);
        expect((await post('/', { ...FORM, 'cf-turnstile-response': 'human' })).status).toBe(303);
        expect(Object.fromEntries(checks.at(-1)!)).toMatchObject({ secret: 'secret-key-0123456789', response: 'human' });
    });

    it('does not count robots against the hour', async () => {
        turnOn();
        for (let i = 0; i < 8; i++) await post('/', { ...FORM, 'cf-turnstile-response': 'robot' });
        expect((await post('/', { ...FORM, 'cf-turnstile-response': 'human' })).status).toBe(303);
    });

    it('takes nobody when the check cannot be made', async () => {
        turnOn();
        verify.closeAllConnections();
        await new Promise((resolve) => verify.close(resolve));
        expect((await post('/', { ...FORM, 'cf-turnstile-response': 'human' })).status).toBe(400);
        await new Promise<void>((resolve) => verify.listen(0, '127.0.0.1', resolve));
    });

    it('is not turned on by a secret Cloudflare does not know, or by half a pair', async () => {
        turnOn('site-key-0123456789 wrong-key-0123456789');
        expect(await page('/')).not.toContain('data-sitekey');
        turnOn('site-key-0123456789');
        expect(await page('/')).not.toContain('data-sitekey');
    });

    it('waits for an answer that shows the secret is known', async () => {
        for (const answer of ['<html>502 Bad Gateway</html>', '{"success":false,"error-codes":["internal-error"]}', '']) {
            fs.writeFileSync(at('stubs', 'curl-answer'), answer);
            turnOn();
            expect(await page('/')).not.toContain('data-sitekey');
        }
        // Not marked as looked at, so the next run asks again.
        fs.rmSync(at('stubs', 'curl-answer'));
        signups();
        expect(await page('/')).toContain('data-sitekey');
    });

    it('stays as it was while the keys cannot be read, and goes when they are removed', async () => {
        turnOn();
        fs.writeFileSync(at('stubs', 'ssm-down'), '');
        lookAgain();
        expect(await page('/')).toContain('data-sitekey');
        fs.rmSync(at('stubs', 'ssm-down'));
        fs.rmSync(at('stubs', KEYS));
        lookAgain();
        expect(await page('/')).not.toContain('data-sitekey');
    });

    it('is looked for only every few minutes', () => {
        fs.writeFileSync(at('log'), '');
        signups();
        expect(log()).not.toContain('signup/turnstile');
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

    it.each([
        ['98765 43210', '9876543210'], ['+91 98765-43210', '9876543210'], ['919876543210', '9876543210'],
        ['09876543210', '9876543210'], ['9123456780', '9123456780']
    ])('takes %s as a phone number', (phone, kept) => {
        const { request, errors } = validate(new URLSearchParams({ ...FORM, phone }));
        expect(errors).toEqual({});
        expect(request.phone).toBe(kept);
    });

    it.each(['987654321', '98765432101', '0987654321', '+1 98765 43210', '+44 20 7946 0958', ''])('does not take "%s"', (phone) => {
        expect(validate(new URLSearchParams({ ...FORM, phone })).errors).toEqual({ phone: 'Enter a 10-digit phone number.' });
    });

    it('checks the fields in the page with the same rules', async () => {
        const response = await fetch(`${base}/`);
        expect(response.headers.get('content-security-policy')).toContain("script-src 'self'");
        expect(await response.text()).toContain('<script type="module" src="/form.mjs"></script>');
        for (const name of ['form.mjs', 'checks.mjs']) {
            const script = await fetch(`${base}/${name}`);
            expect(script.headers.get('content-type')).toContain('text/javascript');
            expect(await script.text()).toBe(fs.readFileSync(path.join(HERE, '..', 'host', 'signup', name), 'utf8'));
        }
        expect((await fetch(`${base}/server.mjs`)).status).toBe(404);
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
