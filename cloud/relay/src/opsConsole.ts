// The ops console page (#154): one static page served by the relay at
// /ops. It explains the sign-in, then signs staff in through the Cognito ops
// pool's managed login (authorization code with PKCE, MFA required by the pool)
// and calls /ops/api/* with the access token. All data is written with
// textContent, never as HTML. The CSP allows no inline script or style.

export const OPS_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex">
<title>NalamDesk ops</title>
<script src="/ops/theme.js"></script>
<link rel="stylesheet" href="/ops/app.css">
<script src="/ops/app.js" defer></script>
</head>
<body>
<header class="bar">
  <img class="logo light-only" src="/ops/logo.svg" alt="NalamDesk">
  <img class="logo dark-only" src="/ops/logo-dark.svg" alt="NalamDesk">
  <span class="product">Ops console</span>
  <span id="env" class="badge" hidden></span>
  <span class="spacer"></span>
  <span id="who" class="muted"></span>
  <fieldset class="theme">
    <legend class="sr-only">Theme</legend>
    <label><input type="radio" name="theme" value="system" checked><span>System</span></label>
    <label><input type="radio" name="theme" value="light"><span>Light</span></label>
    <label><input type="radio" name="theme" value="dark"><span>Dark</span></label>
  </fieldset>
  <button id="signout" type="button" hidden>Sign out</button>
</header>
<main>
  <p id="status" class="banner" role="alert"></p>

  <section id="signin" class="signin" hidden>
    <div class="card">
      <h1>Staff sign-in</h1>
      <p class="muted">For NalamDesk staff who approve clinic computers for ABDM. Have your phone with you.</p>
      <ol class="steps">
        <li><strong>Email</strong><span>Your NalamDesk staff email.</span></li>
        <li><strong>Password</strong><span>Your ops console password.</span></li>
        <li><strong>6-digit code from your authenticator app</strong><span>Open the app on your phone (the one you scanned the QR code with) and type the current code. It changes every 30 seconds. It is not sent by email or SMS.</span></li>
      </ol>
      <p class="muted small">First time? After your temporary password you choose a new one, then scan a QR code with an authenticator app such as Google Authenticator or Microsoft Authenticator.</p>
      <button id="signin-button" type="button" class="primary wide">Continue to sign in</button>
      <p class="muted small center">You type your password and code on the Amazon sign-in page that opens next.</p>
    </div>
  </section>

  <div id="console" hidden>
    <nav class="tabs" aria-label="Sections">
      <button id="tab-requests" type="button" aria-controls="view-requests" aria-current="page">Pairing requests <span id="count" class="count" hidden></span></button>
      <button id="tab-devices" type="button" aria-controls="view-devices">Devices</button>
    </nav>

    <section id="view-requests" aria-labelledby="requests-title">
      <div class="head">
        <div>
          <h1 id="requests-title">Pairing requests</h1>
          <p class="muted">Clinic computers asking to connect to ABDM. A request lapses after 24 hours.</p>
        </div>
        <button id="refresh" type="button">Refresh</button>
      </div>
      <ol class="guide">
        <li><strong>Check the facility in HFR</strong><span>Confirm the HFR ID belongs to the clinic asking.</span></li>
        <li><strong>Link it in ABDM</strong><span>Link the facility to the NalamDesk bridge.</span></li>
        <li><strong>Approve and read out the code</strong><span>Only to the contact registered in HFR. It works for 15 minutes.</span></li>
      </ol>
      <ul id="requests" class="list"></ul>
      <div id="requests-empty" class="card empty" hidden>
        <strong>No requests waiting</strong>
        <p class="muted">A request appears here when a clinic starts pairing on its computer. Press Refresh to check again.</p>
      </div>
    </section>

    <section id="view-devices" aria-labelledby="devices-title" hidden>
      <div class="head">
        <div>
          <h1 id="devices-title">Devices</h1>
          <p class="muted">Every clinic that has paired a computer. A clinic has one active computer at a time.</p>
        </div>
        <button id="refresh-devices" type="button">Refresh</button>
      </div>
      <div class="filter">
        <label for="hip">Filter by HFR ID</label>
        <input id="hip" type="search" placeholder="IN2710000123" autocomplete="off" spellcheck="false">
      </div>
      <ul id="devices" class="list"></ul>
      <div id="devices-empty" class="card empty" hidden><strong id="devices-empty-title"></strong><p id="devices-empty-text" class="muted"></p></div>
    </section>
  </div>
</main>

<dialog id="approve-dialog" aria-labelledby="approve-title">
  <form method="dialog" id="approve-form">
    <h2 id="approve-title">Approve <span id="approve-hfr" class="mono"></span></h2>
    <p class="muted">Computer: <span id="approve-label"></span><br>Key <span id="approve-key" class="mono"></span></p>
    <label class="check"><input type="checkbox" required> I checked this facility in HFR.</label>
    <label class="check"><input type="checkbox" required> It is linked to the NalamDesk bridge in ABDM.</label>
    <label class="check"><input type="checkbox" required> I will read the code only to the contact registered in HFR.</label>
    <div class="actions">
      <button value="cancel" formnovalidate>Cancel</button>
      <button value="approve" class="primary">Approve and show code</button>
    </div>
  </form>
</dialog>

<dialog id="code-dialog" aria-labelledby="code-title">
  <form method="dialog">
    <h2 id="code-title">Read this code to the clinic</h2>
    <p class="muted">For <span id="code-hfr" class="mono"></span>. The clinic types it on the computer that asked.</p>
    <p class="code" id="code"></p>
    <p id="code-left" class="center"></p>
    <p class="muted small">It works once and is not shown again. If it is lost, close this and press New code.</p>
    <div class="actions"><button class="primary">I have read it out</button></div>
  </form>
</dialog>

<dialog id="confirm-dialog" aria-labelledby="confirm-title">
  <form method="dialog">
    <h2 id="confirm-title"></h2>
    <p id="confirm-text"></p>
    <div class="actions">
      <button value="cancel">Cancel</button>
      <button id="confirm-yes" value="yes" class="danger"></button>
    </div>
  </form>
</dialog>
</body>
</html>
`;

// Runs in the head, before the page is drawn, so a picked theme never flashes
// the other one. With nothing picked the computer's setting applies.
export const OPS_THEME_JS = `'use strict';
(() => {
  const KEY = 'ops.theme';
  const root = document.documentElement;
  const picked = () => {
    try {
      const value = localStorage.getItem(KEY);
      return value === 'light' || value === 'dark' ? value : 'system';
    } catch {
      return 'system';
    }
  };
  const apply = (value) => {
    if (value === 'system') delete root.dataset.theme;
    else root.dataset.theme = value;
  };
  apply(picked());
  document.addEventListener('DOMContentLoaded', () => {
    const current = picked();
    for (const input of document.querySelectorAll('input[name="theme"]')) {
      input.checked = input.value === current;
      input.addEventListener('change', () => {
        apply(input.value);
        try {
          if (input.value === 'system') localStorage.removeItem(KEY);
          else localStorage.setItem(KEY, input.value);
        } catch {
          // Not remembered when the browser blocks storage.
        }
      });
    }
  });
})();
`;

export const OPS_CSS = `:root { color-scheme: light dark; --bg: light-dark(#f8fafc, #0b1120); --card: light-dark(#ffffff, #131c2e); --text: light-dark(#0f172a, #e8eef7); --muted: light-dark(#475569, #a3b1c6); --line: light-dark(#e2e8f0, #27344c); --field: light-dark(#94a3b8, #5b6b85); --accent: light-dark(#1868db, #3b82f6); --hover: light-dark(#1254b0, #2563eb); --on-accent: #ffffff; --soft: light-dark(#eaf2fd, #172a4a); --danger: light-dark(#b42318, #ff8a80); --ok: light-dark(#15803d, #6ee7a0); --ok-soft: light-dark(#e7f6ec, #12301f); --warn: light-dark(#92600a, #f5c563); --warn-soft: light-dark(#fdf3dc, #33270f); }
:root[data-theme="light"] { color-scheme: light; }
:root[data-theme="dark"] { color-scheme: dark; }
* { box-sizing: border-box; }
[hidden] { display: none !important; }
body { margin: 0; font: 15px/1.5 Inter, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: var(--text); background: var(--bg); }
h1 { font-size: 22px; line-height: 1.3; letter-spacing: -.01em; margin: 0 0 4px; }
h2 { font-size: 18px; margin: 0 0 8px; }
p { margin: 0 0 12px; }
.muted { color: var(--muted); }
.small { font-size: 13px; }
.center { text-align: center; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.bar { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; min-height: 60px; padding: 10px 24px; background: var(--card); border-bottom: 1px solid var(--line); }
.logo { height: 28px; width: auto; }
.dark-only { display: none; }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) .dark-only { display: inline; } :root:not([data-theme="light"]) .light-only { display: none; } }
:root[data-theme="dark"] .dark-only { display: inline; }
:root[data-theme="dark"] .light-only { display: none; }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.theme { display: flex; margin: 0; padding: 2px; border: 1px solid var(--line); border-radius: 8px; }
.theme label { position: relative; display: flex; font-weight: 400; font-size: 13px; }
.theme input { position: absolute; width: 1px; height: 1px; min-height: 0; margin: 0; opacity: 0; }
.theme span { padding: 4px 10px; border-radius: 6px; color: var(--muted); cursor: pointer; }
.theme input:checked + span { background: var(--soft); color: var(--text); font-weight: 600; }
.theme input:focus-visible + span { outline: 2px solid var(--accent); outline-offset: 1px; }
.product { font-weight: 600; color: var(--muted); border-left: 1px solid var(--line); padding-left: 12px; }
.spacer { flex: 1; }
.badge { display: inline-block; font-size: 12px; font-weight: 600; padding: 2px 10px; border-radius: 999px; background: var(--soft); color: var(--accent); white-space: nowrap; }
.badge.ok { background: var(--ok-soft); color: var(--ok); }
.badge.warn { background: var(--warn-soft); color: var(--warn); }
.badge.off { background: var(--bg); color: var(--muted); border: 1px solid var(--line); }
main { max-width: 920px; margin: 0 auto; padding: 24px 16px 56px; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 8px; padding: 20px 24px; }
.banner { background: var(--card); border: 1px solid var(--danger); color: var(--danger); border-radius: 8px; padding: 10px 14px; }
.banner:empty { display: none; }
.signin { max-width: 460px; margin: 24px auto 0; }
.steps { list-style: none; counter-reset: step; padding: 0; margin: 20px 0; }
.steps li { counter-increment: step; position: relative; padding: 0 0 14px 40px; }
.steps li::before, .guide li::before { content: counter(step); position: absolute; width: 26px; height: 26px; border-radius: 50%; background: var(--soft); color: var(--accent); font-size: 13px; font-weight: 700; display: flex; align-items: center; justify-content: center; }
.steps li::before { left: 0; top: -2px; }
.steps strong, .guide strong { display: block; }
.steps span, .guide span { color: var(--muted); font-size: 14px; }
.tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--line); margin-bottom: 24px; }
.tabs button { border: 0; border-bottom: 3px solid transparent; border-radius: 0; background: transparent; color: var(--muted); padding: 8px 14px; }
.tabs button[aria-current] { color: var(--text); border-bottom-color: var(--accent); font-weight: 600; }
.count { display: inline-block; min-width: 20px; margin-left: 4px; padding: 0 6px; border-radius: 999px; background: var(--accent); color: var(--on-accent); font-size: 12px; font-weight: 700; }
.head { display: flex; gap: 16px; align-items: flex-start; justify-content: space-between; margin-bottom: 8px; }
.guide { list-style: none; counter-reset: step; display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; padding: 0; margin: 8px 0 20px; }
.guide li { counter-increment: step; position: relative; background: var(--card); border: 1px solid var(--line); border-radius: 8px; padding: 46px 14px 12px; }
.guide li::before { left: 14px; top: 12px; }
.list { list-style: none; padding: 0; margin: 0; display: grid; gap: 12px; }
.item { display: flex; flex-wrap: wrap; gap: 16px; align-items: flex-start; justify-content: space-between; }
.item .body { flex: 1 1 320px; min-width: 0; overflow-wrap: anywhere; }
.title { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin-bottom: 4px; }
.title strong { font-size: 17px; }
dl { display: grid; grid-template-columns: auto 1fr; gap: 2px 16px; margin: 0; font-size: 14px; }
dt { color: var(--muted); }
dd { margin: 0; }
.row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.empty { text-align: center; padding: 32px 24px; }
.empty p { margin: 4px 0 0; }
label { font-weight: 600; font-size: 14px; }
.filter { display: flex; flex-direction: column; gap: 4px; max-width: 320px; margin: 8px 0 16px; }
.earlier { flex-basis: 100%; border-top: 1px solid var(--line); padding-top: 10px; font-size: 14px; }
.earlier summary { cursor: pointer; color: var(--muted); }
.earlier ul { list-style: none; margin: 0; padding: 0; }
.earlier li { display: flex; flex-wrap: wrap; gap: 8px 16px; align-items: center; justify-content: space-between; padding: 10px 0; }
.earlier li + li { border-top: 1px solid var(--line); }
.earlier .body { flex: 1 1 320px; min-width: 0; overflow-wrap: anywhere; }
.earlier .badge { margin-left: 8px; }
button { font: inherit; font-weight: 500; min-height: 40px; padding: 7px 16px; border: 1px solid var(--line); border-radius: 6px; background: var(--card); color: var(--text); cursor: pointer; }
button:hover { background: var(--soft); }
button.primary { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
button.primary:hover { background: var(--hover); }
button.danger { color: var(--danger); border-color: var(--danger); }
button:disabled { opacity: .55; cursor: default; }
button.wide { width: 100%; min-height: 48px; font-weight: 600; margin: 4px 0 10px; }
input { font: inherit; min-height: 40px; padding: 7px 12px; border: 1px solid var(--field); border-radius: 6px; background: var(--card); color: var(--text); }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
dialog { width: min(460px, calc(100vw - 32px)); border: 1px solid var(--line); border-radius: 8px; padding: 24px; color: var(--text); background: var(--card); box-shadow: 0 20px 50px rgb(15 23 42 / .25); }
dialog::backdrop { background: rgb(15 23 42 / .5); }
.check { display: flex; gap: 10px; align-items: flex-start; margin: 10px 0; font-weight: 400; font-size: 15px; }
.check input { width: 18px; height: 18px; min-height: 0; margin: 2px 0 0; flex: none; }
.actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; margin-top: 20px; }
.code { font: 700 36px/1.2 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; letter-spacing: 4px; text-align: center; background: var(--soft); border-radius: 8px; padding: 16px 8px; margin: 12px 0 8px; user-select: all; }
@media (max-width: 640px) { .bar { padding: 10px 16px; } #who { display: none; } .guide { grid-template-columns: 1fr; } .guide li { padding: 12px 14px 12px 52px; } .card { padding: 16px; } .code { font-size: 28px; } }
`;

export const OPS_JS = `'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  const store = window.sessionStorage;
  let config = null;

  const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
  const random = (n) => b64url(crypto.getRandomValues(new Uint8Array(n)));
  const redirectUri = () => location.origin + '/ops/';
  const say = (text) => { $('status').textContent = text || ''; };
  const when = (ms) => new Date(ms).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  const clock = (ms) => new Date(ms).toLocaleTimeString([], { timeStyle: 'short' });

  // What the API's error codes mean to the person reading them.
  const ERRORS = {
    no_request: 'That request has lapsed or was cancelled. Press Refresh.',
    bad_hfr_id: 'An HFR ID is IN followed by 10 digits.',
    no_device: 'That device no longer exists. Press Refresh.',
    already_revoked: 'That device is already revoked.',
    cleanup_failed: 'The device is revoked, but removing its certificate and old mail failed. Try Retry cleanup.',
    unauthorized: 'Your session ended. Sign in again.'
  };
  const fail = (error) => say(error.message);

  function ago(ms) {
    const minutes = Math.floor((Date.now() - ms) / 60000);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return minutes + (minutes === 1 ? ' minute ago' : ' minutes ago');
    const hours = Math.floor(minutes / 60);
    return hours + (hours === 1 ? ' hour ago' : ' hours ago');
  }

  async function signIn() {
    const verifier = random(48);
    const state = random(16);
    store.setItem('ops.verifier', verifier);
    store.setItem('ops.state', state);
    const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
    const url = new URL('https://' + config.authDomain + '/oauth2/authorize');
    url.search = new URLSearchParams({
      response_type: 'code', client_id: config.clientId, redirect_uri: redirectUri(), scope: 'openid',
      code_challenge_method: 'S256', code_challenge: challenge, state
    }).toString();
    location.assign(url.toString());
  }

  async function finishSignIn(params) {
    const expected = store.getItem('ops.state');
    const verifier = store.getItem('ops.verifier');
    store.removeItem('ops.state');
    store.removeItem('ops.verifier');
    history.replaceState(null, '', '/ops/');
    if (!expected || params.get('state') !== expected || !verifier) throw new Error('Sign-in did not match; try again.');
    const res = await fetch('https://' + config.authDomain + '/oauth2/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code', client_id: config.clientId, code: params.get('code'),
        redirect_uri: redirectUri(), code_verifier: verifier
      })
    });
    if (!res.ok) throw new Error('Sign-in failed.');
    const tokens = await res.json();
    store.setItem('ops.token', tokens.access_token);
    // Only to show who is signed in; the relay checks the access token, not this.
    store.setItem('ops.email', emailFrom(tokens.id_token));
    store.setItem('ops.expires', String(Date.now() + (tokens.expires_in - 60) * 1000));
  }

  function emailFrom(idToken) {
    try {
      const part = idToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
      const email = JSON.parse(atob(part)).email;
      return typeof email === 'string' ? email : '';
    } catch {
      return '';
    }
  }

  function token() {
    const value = store.getItem('ops.token');
    return value && Number(store.getItem('ops.expires')) > Date.now() ? value : null;
  }

  function signOut() {
    store.clear();
    const url = new URL('https://' + config.authDomain + '/logout');
    url.search = new URLSearchParams({ client_id: config.clientId, logout_uri: redirectUri() }).toString();
    location.assign(url.toString());
  }

  function showSignIn(message) {
    for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
    $('console').hidden = true;
    $('signout').hidden = true;
    $('who').textContent = '';
    $('signin').hidden = false;
    say(message);
  }

  async function api(method, path, body) {
    const accessToken = token();
    if (!accessToken) {
      showSignIn(ERRORS.unauthorized);
      throw new Error(ERRORS.unauthorized);
    }
    const res = await fetch('/ops/api' + path, {
      method,
      headers: { authorization: 'Bearer ' + accessToken, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined
    });
    if (res.status === 401) { store.removeItem('ops.token'); showSignIn(ERRORS.unauthorized); throw new Error(ERRORS.unauthorized); }
    const data = res.status === 204 ? null : await res.json();
    if (!res.ok) throw new Error((data && (ERRORS[data.error] || data.error)) || ('HTTP ' + res.status));
    return data;
  }

  function element(parent, tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    parent.appendChild(node);
    return node;
  }

  function button(parent, text, className, onClick) {
    const b = element(parent, 'button', text, className);
    b.type = 'button';
    b.addEventListener('click', onClick);
    return b;
  }

  // One card: a heading with a status badge, label and value pairs, and actions.
  function card(list, title, titleClass, badge, tone, facts) {
    const item = element(list, 'li', undefined, 'card item');
    const body = element(item, 'div', undefined, 'body');
    const heading = element(body, 'div', undefined, 'title');
    element(heading, 'strong', title, titleClass);
    element(heading, 'span', badge, 'badge ' + tone);
    const dl = element(body, 'dl');
    for (const [term, value] of facts) {
      element(dl, 'dt', term);
      element(dl, 'dd', value);
    }
    return element(item, 'div', undefined, 'row');
  }

  // Asks before something that cannot be undone.
  function confirmed(title, text, action) {
    const dialog = $('confirm-dialog');
    $('confirm-title').textContent = title;
    $('confirm-text').textContent = text;
    $('confirm-yes').textContent = action;
    dialog.returnValue = '';
    dialog.showModal();
    return new Promise((resolve) => { dialog.onclose = () => resolve(dialog.returnValue === 'yes'); });
  }

  async function loadRequests() {
    const { requests } = await api('GET', '/pairing-requests');
    const list = $('requests');
    list.replaceChildren();
    $('requests-empty').hidden = requests.length > 0;
    $('count').hidden = requests.length === 0;
    $('count').textContent = String(requests.length);
    for (const r of requests) {
      const approved = r.status === 'approved';
      const live = approved && r.codeExpiresAt > Date.now();
      const badge = !approved ? 'Waiting for approval' : live ? 'Code issued, not used yet' : 'Code expired';
      const facts = [
        ['Computer', r.label + (r.appVersion ? ' (NalamDesk ' + r.appVersion + ')' : '')],
        ['Key', r.keyFingerprint],
        ['Asked', ago(r.createdAt) + ', ' + when(r.createdAt)]
      ];
      if (live) facts.push(['Code works until', clock(r.codeExpiresAt)]);
      const actions = card(list, r.hfrId, 'mono', badge, live ? '' : 'warn', facts);
      button(actions, approved ? 'New code' : 'Approve', 'primary', () => approve(r));
      button(actions, 'Reject', 'danger', () => reject(r).catch(fail));
    }
  }

  function showCode(hfrId, code, expiresAt) {
    const dialog = $('code-dialog');
    $('code').textContent = code;
    $('code-hfr').textContent = hfrId;
    const tick = () => {
      const left = Math.max(0, Math.round((expiresAt - Date.now()) / 1000));
      $('code-left').textContent = left
        ? 'Works for ' + Math.floor(left / 60) + ':' + String(left % 60).padStart(2, '0') + ', until ' + clock(expiresAt)
        : 'This code has expired. Close this and press New code.';
    };
    tick();
    const timer = setInterval(tick, 1000);
    dialog.onclose = () => {
      clearInterval(timer);
      $('code').textContent = '';
    };
    dialog.showModal();
  }

  function approve(r) {
    say('');
    $('approve-hfr').textContent = r.hfrId;
    $('approve-key').textContent = r.keyFingerprint;
    $('approve-label').textContent = r.label;
    $('approve-form').reset();
    const dialog = $('approve-dialog');
    // A dismissed dialog keeps the last returnValue; start each one empty.
    dialog.returnValue = '';
    dialog.onclose = async () => {
      if (dialog.returnValue !== 'approve') return;
      try {
        const result = await api('POST', '/pairing-requests/' + encodeURIComponent(r.hfrId) + '/approve', { requestId: r.requestId });
        showCode(r.hfrId, result.code, result.expiresAt);
        await loadRequests();
      } catch (error) { fail(error); }
    };
    dialog.showModal();
  }

  async function reject(r) {
    say('');
    if (!await confirmed('Reject this request?', 'The computer asking for ' + r.hfrId + ' will have to start pairing again.', 'Reject')) return;
    await api('POST', '/pairing-requests/' + encodeURIComponent(r.hfrId) + '/reject', { requestId: r.requestId });
    await loadRequests();
  }

  // Every clinic's computers, as last loaded; the filter works on these.
  let paired = [];

  async function revoke(deviceId) {
    await api('POST', '/devices/' + encodeURIComponent(deviceId) + '/revoke');
    await loadDevices();
  }

  async function loadDevices() {
    paired = (await api('GET', '/devices')).devices;
    showDevices();
  }

  const state = (d) => (d.status === 'active' ? 'Active' : d.revokedReason === 'replaced' ? 'Replaced' : 'Revoked');

  // One card per clinic: its active computer, then the earlier ones folded away.
  function showDevices() {
    const list = $('devices');
    list.replaceChildren();
    const clinics = new Map();
    for (const d of paired) {
      if (!clinics.has(d.hipId)) clinics.set(d.hipId, []);
      clinics.get(d.hipId).push(d);
    }
    const wanted = $('hip').value.trim().toUpperCase();
    const shown = [...clinics].filter(([hipId]) => hipId.includes(wanted));
    for (const [hipId, devices] of shown) {
      const current = devices.find((d) => d.status === 'active');
      const facts = current
        ? [['Computer', current.label], ['Device ID', current.deviceId], ['Paired', when(current.pairedAt)], ['Approved by', current.approvedBy]]
        : [['Computer', 'None. The clinic has to pair again.']];
      const actions = card(list, hipId, 'mono', current ? 'Active' : 'No active computer', current ? 'ok' : 'off', facts);
      if (current) {
        button(actions, 'Revoke', 'danger', async () => {
          say('');
          if (!await confirmed('Revoke this computer?', current.label + ' stops receiving ABDM messages for ' + hipId + '. The clinic will have to pair again.', 'Revoke')) return;
          revoke(current.deviceId).catch(fail);
        });
      }
      const earlier = devices.filter((d) => d !== current);
      if (earlier.length) showEarlier(actions.parentElement, earlier);
    }
    $('devices-empty').hidden = shown.length > 0;
    $('devices-empty-title').textContent = paired.length ? 'No clinic matches ' + wanted : 'No computers paired yet';
    $('devices-empty-text').textContent = paired.length
      ? 'Clear the filter to see every clinic.'
      : 'A clinic appears here once it pairs a computer with an approved code.';
  }

  function showEarlier(item, devices) {
    const details = element(item, 'details', undefined, 'earlier');
    const pending = devices.filter((d) => d.cleanupPending).length;
    element(details, 'summary', devices.length + (devices.length === 1 ? ' earlier computer' : ' earlier computers')
      + (pending ? ', cleanup pending for ' + pending : ''));
    const list = element(details, 'ul');
    for (const d of devices) {
      const row = element(list, 'li');
      const text = element(row, 'div', undefined, 'body');
      element(text, 'strong', d.label);
      element(text, 'span', state(d), 'badge off');
      element(text, 'div', d.deviceId + ', paired ' + when(d.pairedAt) + (d.revokedAt ? ', removed ' + when(d.revokedAt) : ''), 'muted small');
      if (d.cleanupPending) {
        element(text, 'div', 'It can no longer connect, but removing its certificate and old mail has not finished.', 'small');
        button(row, 'Retry cleanup', '', () => revoke(d.deviceId).catch(fail));
      }
    }
  }

  function showTab(name) {
    say('');
    for (const tab of ['requests', 'devices']) {
      $('view-' + tab).hidden = tab !== name;
      if (tab === name) $('tab-' + tab).setAttribute('aria-current', 'page');
      else $('tab-' + tab).removeAttribute('aria-current');
    }
  }

  function showEnvironment() {
    const sandbox = location.hostname.startsWith('abdm-sandbox.');
    if (!sandbox && !location.hostname.startsWith('abdm.')) return;
    $('env').textContent = sandbox ? 'Test (ABDM sandbox)' : 'Production';
    $('env').className = 'badge ' + (sandbox ? 'warn' : 'ok');
    $('env').hidden = false;
  }

  async function start() {
    showEnvironment();
    $('signin-button').addEventListener('click', () => signIn().catch(fail));
    $('signout').addEventListener('click', signOut);
    $('refresh').addEventListener('click', () => { say(''); loadRequests().catch(fail); });
    $('tab-requests').addEventListener('click', () => { showTab('requests'); loadRequests().catch(fail); });
    $('tab-devices').addEventListener('click', () => { showTab('devices'); loadDevices().catch(fail); });
    $('refresh-devices').addEventListener('click', () => { say(''); loadDevices().catch(fail); });
    $('hip').addEventListener('input', showDevices);
    // Esc must not throw away a code that is never shown again. Cancelling the
    // key itself is needed: browsers ignore a second preventDefault on cancel.
    $('code-dialog').addEventListener('keydown', (event) => { if (event.key === 'Escape') event.preventDefault(); });
    $('code-dialog').addEventListener('cancel', (event) => event.preventDefault());
    const settings = await fetch('/ops/config.json');
    if (!settings.ok) throw new Error('The console could not load (HTTP ' + settings.status + '). Reload the page.');
    config = await settings.json();
    const params = new URLSearchParams(location.search);
    // A sign-in that fails leaves an earlier session, if there is one, as it was.
    if (params.has('code')) await finishSignIn(params).catch(fail);
    if (!token()) return showSignIn($('status').textContent);
    $('who').textContent = store.getItem('ops.email') || '';
    $('signout').hidden = false;
    $('console').hidden = false;
    await loadRequests();
  }

  start().catch(fail);
})();
`;
