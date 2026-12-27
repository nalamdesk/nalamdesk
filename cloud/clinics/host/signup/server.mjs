// The hosted sign-up page: a clinic asks for a server, staff approve it from a
// link, and the clinic reads its sign-in details on its own private page. Where
// the host offers sealed records (SIGNUP_SEALED), an organisation asks instead,
// and what appears on its page is a link that sets it up on its own computer.
//
// It runs in a container with no network but Caddy, no AWS access and nothing
// of any clinic. Through Caddy it can reach one address outside: Cloudflare's
// check of the CAPTCHA, when the host has the keys for one. It only writes what was asked into an inbox and shows what the
// host put in the outbox (host/nalamdesk-host, `signups`). Everything in the
// inbox is checked again there, and an approval carries a token only the host
// could have made. No dependencies: it runs on the server image's Node.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** As desktop/src/shared/terms.ts. */
export const TERMS_VERSION = '2026-12-24';
const TERMS_URL = 'https://nalamdesk.com/terms/';
const PRIVACY_URL = 'https://nalamdesk.com/privacy/';

/** Requests one address may send in an hour, and everyone together. */
const PER_ADDRESS = 5;
const PER_HOUR = 40;
/** Requests that may wait for approval at once. */
export const MAX_WAITING = 50;
const MAX_BODY = 8 * 1024;
/** Cloudflare Turnstile: the script the form loads, and where Caddy passes the check on. */
const TURNSTILE = 'https://challenges.cloudflare.com';
const VERIFY_URL = 'http://nd-caddy:8081/turnstile/v0/siteverify';

const RID = /^[a-f0-9]{32}$/;
const TOKEN = /^[a-f0-9]{64}$/;
const CLINIC_ID = /^[a-z0-9][a-z0-9-]{1,40}$/;

const FIELDS = { clinicName: 120, clinicId: 41, contactName: 80, email: 120, phone: 20, city: 60, notes: 500 };

const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

/** Lowercase letters, digits and single hyphens, from a clinic's name. */
export function suggestClinicId(name) {
    return name.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 41).replace(/-+$/, '');
}

/** Checks a submitted form: the clean request, and a message for each field that is wrong. */
export function validate(form, sealed = false) {
    const line = (name) => String(form.get(name) ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    const request = {
        clinicName: line('clinicName'),
        clinicId: line('clinicId').toLowerCase(),
        contactName: line('contactName'),
        email: line('email').toLowerCase(),
        phone: line('phone').replace(/[\s().-]/g, ''),
        city: line('city'),
        notes: line('notes')
    };
    const errors = {};
    for (const [field, max] of Object.entries(FIELDS)) {
        if (request[field].length > max) errors[field] = `Keep this under ${max} characters.`;
    }
    if (request.clinicName.length < 3) errors.clinicName = sealed ? "Enter your organisation's name." : 'Enter your clinic or hospital name.';
    if (request.clinicId && (!CLINIC_ID.test(request.clinicId) || request.clinicId.includes('--') || request.clinicId.endsWith('-'))) {
        errors.clinicId = 'Use 2 to 41 lowercase letters, digits and single hyphens.';
    }
    if (request.contactName.length < 2) errors.contactName = 'Enter your name.';
    if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}$/.test(request.email)) errors.email = 'Enter an email address we can reach you at.';
    if (!/^\+?[0-9]{8,15}$/.test(request.phone)) errors.phone = 'Enter a phone number, with the country code if outside India.';
    if (request.city.length < 2) errors.city = 'Enter your city or town.';
    if (form.get('terms') !== 'yes') errors.terms = 'Accept the terms to continue.';
    // An organisation has no link of its own.
    if (sealed) request.clinicId = '';
    // A name in another script gives no link; the host then makes one up.
    else if (!request.clinicId) request.clinicId = suggestClinicId(request.clinicName);
    return { request, errors };
}

const STYLE = `
:root{--bg:#eef2f5;--card:#fff;--text:#0f172a;--muted:#475569;--line:#dbe2ea;--accent:#1868db;--hover:#1254b0;--soft:#eaf2fd;--error:#b42318}
.dark-logo{display:none}
@media (prefers-color-scheme:dark){:root{--bg:#0b1120;--card:#131c2e;--text:#e8eef7;--muted:#a3b1c6;--line:#27344c;--accent:#3b82f6;--hover:#2563eb;--soft:#172a4a;--error:#ff8a80}.dark-logo{display:inline}.light-logo{display:none}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:16px/1.55 Inter,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:480px;margin:0 auto;padding:32px 16px 48px}
header img{height:36px;width:auto}
header{margin-bottom:20px}
.card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:24px;margin-bottom:16px}
h1{font-size:24px;line-height:1.2;letter-spacing:-.015em;margin:0 0 8px}
p{margin:0 0 14px}
.muted{color:var(--muted)}
.small{font-size:14px}
label{display:block;font-weight:600;font-size:14px;margin:16px 0 6px}
label .muted{font-weight:400}
input:not([type=checkbox]),textarea{width:100%;min-height:44px;padding:10px 12px;font:inherit;color:var(--text);background:var(--card);border:1px solid var(--line);border-radius:10px}
textarea{min-height:80px;resize:vertical}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.affix{display:flex}
.affix input{border-radius:10px 0 0 10px!important;min-width:0}
.affix span{display:flex;align-items:center;padding:0 10px;border:1px solid var(--line);border-left:0;border-radius:0 10px 10px 0;color:var(--muted);font-size:13px;white-space:nowrap;background:var(--soft)}
.check{display:flex;gap:10px;align-items:flex-start;font-weight:400;font-size:15px}
.check input{width:20px;height:20px;margin:2px 0 0;flex:none}
button,.button{display:block;width:100%;min-height:48px;margin-top:20px;padding:12px 16px;font:inherit;font-weight:600;text-align:center;text-decoration:none;color:#fff;background:var(--accent);border:0;border-radius:10px;cursor:pointer;overflow-wrap:anywhere}
button:hover,.button:hover{background:var(--hover)}
.plain{color:var(--text);background:transparent;border:1px solid var(--line);margin-top:10px}
.plain:hover{background:var(--soft)}
.button+p{margin-top:10px}
.error{color:var(--error);font-size:14px;margin:6px 0 0}
.banner{background:var(--soft);border-radius:10px;padding:12px 14px;margin-bottom:16px}
.banner.bad{color:var(--error);background:transparent;border:1px solid var(--error)}
dl{margin:0}
dt{color:var(--muted);font-size:13px;margin-top:14px}
dd{margin:2px 0 0;overflow-wrap:anywhere}
code{font:600 17px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;user-select:all}
a{color:var(--accent)}
.trap{position:absolute;left:-10000px;width:1px;height:1px;overflow:hidden}
@media (max-width:520px){.affix{display:block}.affix input{border-radius:10px 10px 0 0!important}.affix span{min-height:32px;border-left:1px solid var(--line);border-top:0;border-radius:0 0 10px 10px}}
.cf-turnstile{margin-top:16px;min-height:65px}
.row{border-top:1px solid var(--line);padding-top:12px;margin-top:12px;overflow-wrap:anywhere}
.row>span{min-width:0}
`;

function page(title, body, refresh) {
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
${refresh ? `<meta http-equiv="refresh" content="${refresh}">` : ''}
<title>${escape(title)} · NalamDesk</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<header><img class="light-logo" src="/logo.svg" alt="NalamDesk"><img class="dark-logo" src="/logo-dark.svg" alt="NalamDesk"></header>
${body}
</main>
</body>
</html>`;
}

const message = (title, html, refresh) => page(title, `<section class="card"><h1>${escape(title).replace(/&#39;/g, "'")}</h1>${html}</section>`, refresh);

// The sandbox is where clinics try the beta: nobody's real records belong there.
const BETA = '<div class="banner">Early access to the beta. This is a test environment, so please do not enter real patient information.</div>';

/** What the form says of sealed records. Nothing here may promise more than the design does. */
const SEALED_PROMISE = `<p><strong>End-to-end encrypted. Zero knowledge.</strong> Your records are sealed on your devices. NalamDesk stores them and holds no key to open them.</p>
<p class="muted small">If you lose every device and every recovery code, nobody can open them, including us.</p>`;

/** Shown instead of the form once the host has no room for another clinic. */
export const fullPage = () => message('Early access is full',
    '<p>All our early access places are taken for now. Please try again later.</p><a class="button plain" href="https://nalamdesk.com/" rel="noreferrer">About NalamDesk</a>');

export function formPage({ domain, values = {}, errors = {}, problem = '', siteKey = '', beta = false, sealed = false }) {
    const v = (name) => escape(values[name]);
    const err = (name) => (errors[name] ? `<p class="error" id="${name}-error">${escape(errors[name])}</p>` : '');
    const aria = (name) => (errors[name] ? ` aria-invalid="true" aria-describedby="${name}-error"` : '');
    const count = Object.keys(errors).length;
    const banner = problem || (count ? `Check the ${count === 1 ? 'field' : `${count} fields`} marked below.` : '');
    const input = (name, label, attrs, hint = '') =>
        `<label for="${name}">${label}${hint ? ` <span class="muted">${hint}</span>` : ''}</label><input id="${name}" name="${name}" value="${v(name)}" maxlength="${FIELDS[name]}" ${attrs}${aria(name)}>${err(name)}`;
    const title = sealed ? 'Set up your organisation' : 'Set up your clinic';
    return page(title, `
${banner ? `<div class="banner bad" role="alert">${escape(banner)}</div>` : ''}
${beta ? BETA : ''}
<section class="card">
<h1>${title}</h1>
${sealed ? `<p class="muted">Ask for a NalamDesk organisation that we host. We check each request, then your setup link appears on a private page you get when you send this.</p>
${SEALED_PROMISE}` : '<p class="muted">Ask for a NalamDesk we run for you. We check each request, then your sign-in details appear on a private page you get when you send this.</p>'}
<form method="post" action="/" novalidate>
${input('clinicName', sealed ? 'Organisation name' : 'Clinic or hospital name', 'autocomplete="organization" required')}
${sealed ? '' : `<label for="clinicId">Clinic link <span class="muted">optional</span></label>
<div class="affix"><input id="clinicId" name="clinicId" value="${v('clinicId')}" maxlength="${FIELDS.clinicId}" autocapitalize="none" spellcheck="false"${aria('clinicId')}><span>.${escape(domain)}</span></div>${err('clinicId')}`}
${input('contactName', 'Your name', 'autocomplete="name" required')}
${input('email', 'Email', 'type="email" autocomplete="email" required')}
${input('phone', 'Phone', 'type="tel" autocomplete="tel" required')}
${input('city', 'City or town', 'autocomplete="address-level2" required')}
<label for="notes">Anything we should know? <span class="muted">optional</span></label>
<textarea id="notes" name="notes" maxlength="${FIELDS.notes}"${aria('notes')}>${v('notes')}</textarea>${err('notes')}
<div class="trap" aria-hidden="true"><label for="website">Website</label><input id="website" name="website" tabindex="-1" autocomplete="off"></div>
<label class="check"><input type="checkbox" name="terms" value="yes"${values.terms === 'yes' ? ' checked' : ''}${aria('terms')}><span>I accept the <a href="${TERMS_URL}" target="_blank" rel="noopener">Terms of Use</a> and <a href="${PRIVACY_URL}" target="_blank" rel="noopener">Privacy Policy</a> for my ${sealed ? 'organisation' : 'clinic'}.</span></label>${err('terms')}
${siteKey ? `<div class="cf-turnstile" data-sitekey="${escape(siteKey)}" data-action="signup" data-size="flexible"></div>
<noscript><p class="error">Turn on JavaScript to send this form.</p></noscript>` : ''}
<button type="submit">Send request</button>
</form>
</section>${siteKey ? `\n<script src="${TURNSTILE}/turnstile/v0/api.js" async defer></script>` : ''}`);
}

// A clinic opens beside this page: its sign-in details are still needed here.
const NEW_TAB = 'target="_blank" rel="noopener noreferrer"';
const link = (url) => `<a href="${escape(url)}" ${NEW_TAB}>${escape(url)}</a>`;
const action = (path, label, className = '') => `<form method="post" action="${escape(path)}"><button type="submit"${className ? ` class="${className}"` : ''}>${label}</button></form>`;
const when = (iso) => {
    const time = Date.parse(iso);
    return Number.isNaN(time) ? '' : new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' }).format(time);
};

/** The requester's own page, at an address only they have. */
export function statusPage(rid, state, working, beta = false, sealed = false) {
    const name = `<strong>${escape(state.clinicName)}</strong>`;
    const thing = sealed ? 'organisation' : 'clinic';
    const keep = `<div class="banner"><strong>Keep this page.</strong> Bookmark it or copy its address. It is the only way to get your ${sealed ? 'setup link' : 'sign-in details'}.</div>`;
    switch (state.status) {
        case 'pending':
            return message('We have your request', `${keep}<p>We check each request before setting up ${name}. This page updates by itself.</p>`, 30);
        case 'approved':
            return message(`Setting up your ${thing}`, `<p>${name} was approved and is being set up. This takes a few minutes. This page updates by itself.</p>`, 10);
        case 'ready': {
            const details = state.details;
            // Sealed records: the organisation makes its own sign-in on its own computer, so there are none to show.
            if (details?.setupLink) {
                return page('Set up your organisation', `
${beta ? BETA : ''}
<section class="card">
<h1>You can set up ${escape(state.clinicName)} now</h1>
<p>Open the link on the computer you will use first. There you choose your own password and get your Organisation ID and recovery codes.</p>
<a class="button" href="${escape(details.setupLink)}" ${NEW_TAB}>Set up your organisation</a>
<p class="muted small">The link works once. Do not share it. We remove it from this page after 7 days.</p>
${working === 'saved' ? '<p class="muted small" role="status">Removing…</p>' : action(`/s/${rid}/saved`, "I've set it up, remove the link", 'plain')}
</section>`, working ? 3 : 0);
            }
            if (!details) return message(`Your ${thing} is ready`, `<p>${name} is at ${link(state.link)}. Your sign-in details are being fetched.</p>`, 5);
            const expires = when(details.joinExpires);
            return page('Your clinic is ready', `
${beta ? BETA : ''}
<section class="card">
<h1>Your clinic is ready</h1>
<p>Save these somewhere safe now. We remove them from this page after 7 days.</p>
<dl>
<dt>Clinic link</dt><dd>${link(state.link)}</dd>
<dt>Join code, for your first computer. It works once${expires ? `, until ${escape(expires)}` : ''}.</dt><dd><code>${escape(details.joinCode)}</code></dd>
<dt>User name</dt><dd><code>${escape(details.adminUser)}</code></dd>
<dt>Password</dt><dd><code>${escape(details.adminPassword)}</code></dd>
<dt>Recovery code. Write it down and keep it apart from the password. It opens your clinic's backups.</dt><dd><code>${escape(details.recoveryCode)}</code></dd>
</dl>
<a class="button" href="${escape(state.link)}" ${NEW_TAB}>Open your clinic</a>
${working === 'join' ? '<p class="muted small" role="status">Getting a new join code…</p>' : action(`/s/${rid}/join`, 'Get a new join code', 'plain')}
${working === 'saved' ? '<p class="muted small" role="status">Removing…</p>' : action(`/s/${rid}/saved`, "I've saved these, remove them", 'plain')}
</section>`, working ? 3 : 0);
        }
        case 'done':
            if (!state.link) return message('The setup link was removed', `<p>The link for ${name} is no longer on this page. If you did not set it up, send a new request.</p><a class="button plain" href="/">New request</a>`);
            return message('Your clinic is ready', `<p>${name} is at ${link(state.link)}.</p><p class="muted">The sign-in details were removed from this page.</p>`);
        case 'rejected':
            return message("We couldn't approve this request", `<p>We did not set up ${name}. You can send a new request with more about your ${thing}.</p><a class="button plain" href="/">New request</a>`);
        case 'busy':
            return message('We have too many requests', `<p>We could not take your request for ${name}. Please try again in a few days.</p>`);
        default:
            return message('Something went wrong', `<p>We could not finish setting up ${name}. We have been told and will contact you.</p>`);
    }
}

/** What staff see from the link in the alert. `waiting` counts every request not yet decided. */
export function reviewPage(token, state, decided, waiting = 0, sealed = false) {
    const thing = sealed ? 'organisation' : 'clinic';
    const Thing = sealed ? 'Organisation' : 'Clinic';
    const rows = [[Thing, state.clinicName], ['Link asked for', sealed ? '' : state.clinicId], ['Contact', state.contactName],
        ['Email', state.email], ['Phone', state.phone], ['City', state.city], ['Notes', state.notes]]
        .filter(([, value]) => value)
        .map(([term, value]) => `<dt>${term}</dt><dd>${escape(value)}</dd>`).join('');
    let next = '';
    if (decided) next = '<div class="banner" role="status">Sending your decision…</div>';
    else if (state.status === 'pending') {
        next = `${state.full ? `<div class="banner bad" role="alert">The server has no room for another ${thing}. Make room, then approve again.</div>` : ''}
${action(`/a/${token}/approve`, 'Approve and set up')}${action(`/a/${token}/reject`, 'Reject', 'plain')}`;
    } else if (state.status === 'approved') next = `<div class="banner" role="status">Approved. The ${thing} is being set up.</div>`;
    else if ((state.status === 'ready' || state.status === 'done') && !state.link) next = '<div class="banner" role="status">Approved. The setup link is on their page.</div>';
    else if (state.status === 'ready' || state.status === 'done') next = `<div class="banner" role="status">Approved and set up at ${link(state.link)}</div>`;
    else if (state.status === 'rejected') next = '<div class="banner" role="status">Rejected.</div>';
    else next = '<div class="banner bad" role="alert">Setting up failed. See the host\'s log.</div>';
    const all = waiting > 1 ? `<p class="small"><a href="${escape(`/a/${token}/waiting`)}">See all ${waiting} waiting requests</a></p>` : '';
    return page(`${Thing} request`, `<section class="card"><h1>${Thing} request</h1><dl>${rows}</dl>${next}</section>${all}`,
        decided || state.status === 'approved' ? 5 : 0);
}

/** Every request still waiting, so that staff can clear many at once. */
export function waitingPage(token, requests, deciding) {
    const back = `<p class="small"><a href="${escape(`/a/${token}`)}">Back to the request</a></p>`;
    const card = (html, refresh) => page('Waiting requests', `<section class="card"><h1>Waiting requests</h1>${html}</section>${back}`, refresh);
    if (deciding) return card('<div class="banner" role="status">Rejecting…</div>', 3);
    if (!requests.length) return card('<p>Nothing is waiting.</p>');
    const items = requests.map((r) => `<label class="check row"><input type="checkbox" name="request" value="${r.hash}" checked><span><strong>${escape(r.clinicName)}</strong>, ${escape(r.city)}<br><span class="muted small">${escape([r.contactName, r.email, r.phone].filter(Boolean).join(' · '))}</span>${r.notes ? `<br><span class="small">${escape(r.notes)}</span>` : ''}</span></label>`).join('');
    return card(`<p class="muted">Untick any that are real, then reject the rest. To approve one, use the link in its email.</p>
<form method="post" action="${escape(`/a/${token}/waiting`)}">${items}
<button type="submit">Reject ticked requests</button>
</form>`);
}

const HEADERS = {
    'cache-control': 'no-store',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY'
};

export function createSignupServer({ inbox, outbox, domain, assets = fileURLToPath(new URL('.', import.meta.url)), now = Date.now, verifyUrl = VERIFY_URL, beta = false, sealed = false }) {
    const logos = { '/logo.svg': readFileSync(join(assets, 'logo.svg')), '/logo-dark.svg': readFileSync(join(assets, 'logo-dark.svg')) };
    let hour = 0;
    let sent = new Map();
    let total = 0;

    /** Whether this address may send another request this hour. */
    const mayAsk = (address) => {
        const current = Math.floor(now() / 3_600_000);
        if (current !== hour) { hour = current; sent = new Map(); total = 0; }
        return (sent.get(address) ?? 0) < PER_ADDRESS && total < PER_HOUR;
    };
    /** Counts it, unless it has used the hour up meanwhile. */
    const allow = (address) => {
        if (!mayAsk(address)) return false;
        sent.set(address, (sent.get(address) ?? 0) + 1);
        total++;
        return true;
    };

    const read = (name) => {
        try {
            return JSON.parse(readFileSync(join(outbox, name), 'utf8'));
        } catch {
            return null;
        }
    };
    const inInbox = (name) => existsSync(join(inbox, name));
    const full = () => read('places.json')?.full === true;
    // The host puts the CAPTCHA's keys here once it has them.
    const captcha = () => {
        const keys = read('turnstile.json');
        return keys?.siteKey && keys?.secretKey ? keys : null;
    };
    /** Whether Cloudflare says a person ticked the box. Anything unclear is a no. */
    const human = async (secret, token, address) => {
        try {
            const response = await fetch(verifyUrl, {
                method: 'POST',
                body: new URLSearchParams({ secret, response: token, remoteip: address }),
                signal: AbortSignal.timeout(8000)
            });
            const answer = await response.json();
            // Solved on this page: a widget may list other hostnames too.
            return answer.success === true && answer.hostname === `signup.${domain}` && (!answer.action || answer.action === 'signup');
        } catch {
            console.error('signup: the CAPTCHA could not be checked');
            return false;
        }
    };
    /** Requests still to be decided, as the outbox has them. */
    const undecided = () => readdirSync(outbox)
        .filter((name) => /^a-[a-f0-9]{64}\.json$/.test(name))
        .map((name) => ({ ...read(name), hash: name.slice(2, -5) }))
        .filter((request) => request.status === 'pending');
    // Appears complete or not at all, and never replaces what is waiting.
    const leave = (name, content) => {
        if (inInbox(name)) return;
        const temporary = join(inbox, `.${name}.${randomBytes(6).toString('hex')}`);
        writeFileSync(temporary, content, { mode: 0o600, flag: 'wx' });
        renameSync(temporary, join(inbox, name));
    };
    const waiting = () => readdirSync(inbox).filter((name) => name.endsWith('.request.json')).length
        + readdirSync(outbox).filter((name) => name.startsWith('s-') && read(name)?.status === 'pending').length;

    const send = (response, status, body, headers = {}) => {
        response.writeHead(status, { ...HEADERS, 'content-type': 'text/html; charset=utf-8', ...headers });
        response.end(body);
    };
    const redirect = (response, location) => send(response, 303, '', { location });
    // Only the form loads anything from elsewhere: Cloudflare's script and frame.
    const sendForm = (response, status, options) => {
        const siteKey = captcha()?.siteKey;
        send(response, status, formPage({ domain, siteKey, beta, sealed, ...options }), siteKey ? {
            'content-security-policy': `${HEADERS['content-security-policy']}; script-src ${TURNSTILE}; frame-src ${TURNSTILE}; connect-src ${TURNSTILE}`,
            'referrer-policy': 'strict-origin'
        } : {});
    };
    const missing = (response) => send(response, 404, message('Page not found', '<p>This link has expired or is not complete.</p><a class="button plain" href="/">Ask for ' + (sealed ? 'an organisation' : 'a clinic') + '</a>'));

    const body = (request) => new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        request.on('data', (chunk) => {
            size += chunk.length;
            if (size > MAX_BODY) { reject(new Error('too large')); request.destroy(); return; }
            chunks.push(chunk);
        });
        request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        request.on('error', reject);
    });

    async function handle(request, response) {
        const path = new URL(request.url, 'http://signup').pathname;
        const get = request.method === 'GET' || request.method === 'HEAD';
        const post = request.method === 'POST';

        if (get && logos[path]) return send(response, 200, logos[path], { 'content-type': 'image/svg+xml', 'cache-control': 'max-age=3600' });
        if (get && path === '/health') return send(response, 200, 'ok', { 'content-type': 'text/plain' });
        if (get && path === '/') return full() ? send(response, 200, fullPage()) : sendForm(response, 200, {});

        if (post && path === '/') {
            if (full()) return send(response, 409, fullPage());
            const form = new URLSearchParams(await body(request));
            const values = Object.fromEntries(form);
            // A field people do not see: whoever fills it is not one.
            if (form.get('website')) return redirect(response, '/');
            const { request: asked, errors } = validate(form, sealed);
            if (Object.keys(errors).length) return sendForm(response, 400, { values, errors });
            // Caddy sets this and ignores what the visitor sent.
            const address = String(request.headers['x-forwarded-for'] ?? request.socket.remoteAddress).split(',').pop().trim();
            const busy = () => sendForm(response, 429, { values, problem: 'We have too many requests right now. Please try again in an hour.' });
            if (waiting() >= MAX_WAITING || !mayAsk(address)) return busy();
            const keys = captcha();
            if (keys) {
                const token = form.get('cf-turnstile-response') ?? '';
                // Before it is counted, so that robots cannot use up the hour for clinics.
                if (!token || token.length > 2048 || !await human(keys.secretKey, token, address)) {
                    return sendForm(response, 400, { values, problem: 'Complete the check above the button to show you are not a robot, then send again.' });
                }
            }
            if (!allow(address)) return busy();
            const rid = randomBytes(16).toString('hex');
            leave(`${rid}.request.json`, JSON.stringify({ ...asked, termsVersion: TERMS_VERSION }));
            return redirect(response, `/s/${rid}`);
        }

        let match = /^\/s\/([^/]+)(?:\/(join|saved))?$/.exec(path);
        if (match && RID.test(match[1])) {
            const [, rid, verb] = match;
            const state = read(`s-${rid}.json`);
            if (post && verb) {
                if (state?.status !== 'ready') return redirect(response, `/s/${rid}`);
                leave(`${rid}.${verb}`, '');
                return redirect(response, `/s/${rid}`);
            }
            if (get && !verb) {
                if (state) return send(response, 200, statusPage(rid, state, ['join', 'saved'].find((v) => inInbox(`${rid}.${v}`)), beta, sealed));
                if (!inInbox(`${rid}.request.json`)) return missing(response);
                return send(response, 200, message('We have your request', '<p>One moment…</p>', 3));
            }
        }

        match = /^\/a\/([^/]+)(?:\/(approve|reject|waiting))?$/.exec(path);
        if (match && TOKEN.test(match[1])) {
            const [, token, verb] = match;
            const hash = sha256(token);
            const state = read(`a-${hash}.json`);
            if (!state) return missing(response);
            if (verb === 'waiting') {
                if (post) {
                    const ticked = new URLSearchParams(await body(request)).getAll('request').filter((h) => TOKEN.test(h)).slice(0, MAX_WAITING);
                    if (ticked.length) leave(`${hash}.reject-many`, [token, ...ticked].join('\n'));
                    return redirect(response, `/a/${token}/waiting`);
                }
                if (get) return send(response, 200, waitingPage(token, undecided(), inInbox(`${hash}.reject-many`)));
                return missing(response);
            }
            // Only a button press decides: mail scanners follow links.
            if (post && verb) {
                if (state.status === 'pending') leave(`${hash}.${verb}`, token);
                return redirect(response, `/a/${token}`);
            }
            if (get && !verb) {
                const decided = ['approve', 'reject'].some((v) => inInbox(`${hash}.${v}`));
                return send(response, 200, reviewPage(token, state, decided, undecided().length, sealed));
            }
        }
        return missing(response);
    }

    const server = createServer((request, response) => {
        handle(request, response).catch(() => {
            // Never the path: it holds the private links.
            console.error('signup: a request failed');
            if (!response.headersSent) send(response, 500, message('Something went wrong', '<p>Please try again in a minute.</p>'));
        });
    });
    server.requestTimeout = 15_000;
    server.headersTimeout = 10_000;
    server.maxConnections = 200;
    return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const domain = process.env.SIGNUP_DOMAIN;
    if (!domain) throw new Error('SIGNUP_DOMAIN is not set');
    createSignupServer({ inbox: process.env.SIGNUP_INBOX ?? '/signup/inbox', outbox: process.env.SIGNUP_OUTBOX ?? '/signup/outbox', domain, beta: process.env.STAGE === 'sandbox', sealed: !!process.env.SIGNUP_SEALED })
        .listen(8080, '0.0.0.0', () => console.log('signup: listening'));
    process.on('SIGTERM', () => process.exit(0));
}
