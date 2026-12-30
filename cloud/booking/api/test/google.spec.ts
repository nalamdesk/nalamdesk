import { exportJWK, generateKeyPair, createLocalJWKSet, SignJWT, type JWTPayload } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import { loginFromEnv } from '../src/bootstrap.js';
import { DEFAULT_LIMITS } from '../src/limits.js';
import { LOGIN_POLICY } from '../src/login.js';
import { googleClientId, googleSignIn, type GoogleSignIn } from '../src/google.js';
import { MemoryAccountStore } from '../src/memory.js';
import { harness, newRef, TOMORROW } from './helpers.js';

const CLIENT = '1234567890-abc123.apps.googleusercontent.com';
const SUB = '108177420000000000001';

let google: GoogleSignIn;
let nonce: string;
let token: (claims?: JWTPayload, issuedAgo?: number) => Promise<string>;

beforeAll(async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    google = googleSignIn(CLIENT, createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' }] }));
    token = (claims = {}, issuedAgo = 0) => {
        const at = Math.floor(Date.now() / 1000) - issuedAgo;
        return new SignJWT({ iss: 'https://accounts.google.com', aud: CLIENT, sub: SUB, email: 'patient@example.com', nonce, ...claims })
            .setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuedAt(at).setExpirationTime(at + 3600).sign(privateKey);
    };
});

const setup = async () => {
    const accounts = new MemoryAccountStore();
    const h = await harness({ login: { store: accounts, google } });
    const options = await h.app.request('/api/login/options');
    const nonceCookie = options.headers.get('set-cookie')!.split(';')[0]!;
    nonce = ((await options.json()) as { nonce: string }).nonce;
    const send = (path: string, body: unknown, cookie?: string) =>
        h.app.request(path, { method: 'POST', headers: { 'content-type': 'application/json', cookie: [nonceCookie, cookie].filter(Boolean).join('; ') }, body: JSON.stringify(body) });
    let issued = 0;
    const signIn = async (refs: string[] = [], claims: JWTPayload = {}) => {
        // Every sign-in gets a token of its own, as Google gives one.
        const response = await send('/api/login/google', { credential: await token({ jti: `t${issued++}`, ...claims }), refs });
        expect(response.status).toBe(200);
        return response.headers.get('set-cookie')!.split(';')[0]!;
    };
    const kept = async (cookie: string) => ((await (await h.app.request('/api/me', { headers: { cookie } })).json()) as { visits?: { ref: string }[] }).visits?.map((v) => v.ref);
    return { h, accounts, send, signIn, kept };
};

describe('signing in with Google', () => {
    it('offers Google only, with no mobile routes, when no code sender is set', async () => {
        const { h, send } = await setup();
        expect(await (await h.app.request('/api/login/options')).json()).toEqual({ google: CLIENT, nonce: expect.any(String) });
        expect((await send('/api/login/code', { phone: '9876543210' })).status).toBe(404);
    });

    it('gives the account its own ID and keeps no Google ID or email', async () => {
        const { accounts, signIn, kept } = await setup();
        expect(await kept(await signIn())).toEqual([]);
        await signIn();
        expect(accounts.accounts.size).toBe(1);
        const [id, logins] = [...accounts.accounts][0]!;
        expect(id).toMatch(/^[0-9a-f-]{36}$/);
        expect([...logins]).not.toContain(id);
        const stored = JSON.stringify([[...accounts.identities], [...logins], [...accounts.sessions]]);
        expect(stored).not.toContain(SUB);
        expect(stored).not.toContain('patient@example.com');
    });

    it('refuses a token for another site, from another issuer, unsigned or old', async () => {
        const { send } = await setup();
        const refused = [
            await token({ aud: '999-other.apps.googleusercontent.com' }),
            await token({ iss: 'https://accounts.example.com' }),
            await token({}, 15 * 60),
            `${(await token()).slice(0, -6)}AAAAAA`,
            'junk'
        ];
        for (const credential of refused) expect((await send('/api/login/google', { credential })).status).toBe(403);
        expect((await send('/api/login/google', {})).status).toBe(400);
    });

    it('refuses a token in a browser that was not given its nonce', async () => {
        const { h } = await setup();
        const credential = await token();
        const post = (cookie?: string) => h.app.request('/api/login/google', { method: 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify({ credential }) });
        expect((await post()).status).toBe(403);
        // Knowing the nonce, which is in the token, is not knowing the secret behind it.
        expect((await post(`__Host-nb_nonce=${nonce}`)).status).toBe(403);
    });

    it('lets a token sign in once, however its signature is spelled', async () => {
        const { send } = await setup();
        const credential = await token({ jti: 'once' });
        expect((await send('/api/login/google', { credential })).status).toBe(200);
        expect((await send('/api/login/google', { credential })).status).toBe(403);
        const last = credential.at(-1)!;
        const respelled = credential.slice(0, -1) + String.fromCharCode(last.charCodeAt(0) + 1);
        expect((await send('/api/login/google', { credential: respelled })).status).toBe(403);
    });

    it('caps sign-ins from one address each day', async () => {
        const { send } = await setup();
        const statuses: number[] = [];
        for (let i = 0; i <= DEFAULT_LIMITS.signInsPerAddress; i++) statuses.push((await send('/api/login/google', { credential: await token({ jti: `n${i}` }) })).status);
        expect(statuses.filter((s) => s === 200)).toHaveLength(DEFAULT_LIMITS.signInsPerAddress);
        expect(statuses.at(-1)).toBe(429);
    });

    it('stops checking tokens from an address that keeps sending bad ones', async () => {
        const { send } = await setup();
        for (let i = 0; i < LOGIN_POLICY.refusalsPerAddress; i++) expect((await send('/api/login/google', { credential: 'junk' })).status).toBe(403);
        expect((await send('/api/login/google', { credential: await token() })).status).toBe(429);
    });

    it('keeps visits booked while signed in, whatever number they use', async () => {
        const { h, signIn, kept } = await setup();
        const cookie = await signIn();
        const ref = newRef();
        expect((await h.book({ ref, phone: '9000000000' }, { cookie })).status).toBe(201);
        expect(await kept(cookie)).toEqual([ref]);
    });

    it('brings this device’s visits along, except those another account holds', async () => {
        const { h, accounts, send, signIn, kept } = await setup();
        const ref = newRef();
        await h.book({ ref, phone: '9000000000', slotId: `${TOMORROW}T10:00` });
        const first = await signIn([ref]);
        expect(await kept(first)).toEqual([ref]);
        expect(await kept(await signIn([ref], { sub: 'someone-else' }))).toEqual([]);
        expect((await send('/api/me/delete', { confirm: true }, first)).status).toBe(200);
        expect(accounts.identities.size).toBe(1);
        expect(await kept(await signIn([ref], { sub: 'someone-else' }))).toEqual([ref]);
    });
});

describe('the Google setting', () => {
    it('turns login on with a well-formed client ID only', () => {
        const env = { BOOKING_ACCOUNTS_TABLE: 't' };
        const login = loginFromEnv(env, {} as never, undefined, JSON.stringify({ clientId: CLIENT }))!;
        expect(login.google!.clientId).toBe(CLIENT);
        expect(login.sender).toBeUndefined();
        for (const json of [undefined, '{', 'null', '{}', '{"clientId":"abc"}']) expect(googleClientId(json)).toBeUndefined();
    });
});
