import { describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createGatewayJwtVerifier } from '../src/gatewayJwt.js';

async function signer(kid: string) {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwk = { ...(await exportJWK(publicKey)), kid, alg: 'RS256' };
    const sign = () => new SignJWT({}).setProtectedHeader({ alg: 'RS256', kid }).setIssuedAt().setExpirationTime('5m').sign(privateKey);
    return { jwk, sign };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('createGatewayJwtVerifier with an authorized JWKS', () => {
    it('fetches the certs with the gateway token, and refreshes the token once after a 401', async () => {
        const gw = await signer('gw-1');
        const tokens = ['stale', 'fresh'];
        const invalidate = vi.fn();
        const fetchFn = vi.fn(async (_url: string, init?: RequestInit) => {
            const auth = new Headers(init?.headers).get('authorization');
            return auth === 'Bearer fresh' ? json({ keys: [gw.jwk] }) : new Response(null, { status: 401 });
        });
        const verify = createGatewayJwtVerifier({
            certsUrl: 'https://gw.example/certs',
            authorize: { token: async () => tokens[invalidate.mock.calls.length] as string, invalidate, fetchFn }
        });

        expect(await verify(`Bearer ${await gw.sign()}`)).toBeNull();
        expect(invalidate).toHaveBeenCalledTimes(1);
        expect(fetchFn).toHaveBeenCalledTimes(2);
        expect(fetchFn.mock.calls[0]![0]).toBe('https://gw.example/certs');

        // Cached: a second callback does not refetch.
        expect(await verify(`Bearer ${await gw.sign()}`)).toBeNull();
        expect(fetchFn).toHaveBeenCalledTimes(2);
    });

    it('refetches for an unknown key id after the cooldown, and not before', async () => {
        const first = await signer('gw-1');
        const rotated = await signer('gw-2');
        let now = 0;
        let served = [first.jwk];
        const fetchFn = vi.fn(async () => json({ keys: served }));
        const verify = createGatewayJwtVerifier({
            certsUrl: 'https://gw.example/certs',
            authorize: { token: async () => 't', invalidate: () => undefined, fetchFn, nowMs: () => now }
        });
        expect(await verify(`Bearer ${await first.sign()}`)).toBeNull();
        served = [first.jwk, rotated.jwk];

        now += 5_000;
        expect(await verify(`Bearer ${await rotated.sign()}`)).toBe('gateway_jwt_unknown_key');
        expect(fetchFn).toHaveBeenCalledTimes(1);

        now += 60_000;
        expect(await verify(`Bearer ${await rotated.sign()}`)).toBeNull();
        expect(fetchFn).toHaveBeenCalledTimes(2);
    });

    it('rejects callbacks when the certs cannot be fetched', async () => {
        const gw = await signer('gw-1');
        const verify = createGatewayJwtVerifier({
            certsUrl: 'https://gw.example/certs',
            authorize: { token: async () => 't', invalidate: () => undefined, fetchFn: async () => new Response(null, { status: 503 }) }
        });
        expect(await verify(`Bearer ${await gw.sign()}`)).toBe('gateway_jwt_keys_unavailable:gateway_certs_unavailable:503');
    });
});

describe('createGatewayJwtVerifier says why it refused', () => {
    const setup = async () => {
        const { publicKey, privateKey } = await generateKeyPair('RS256');
        const jwk = { ...(await exportJWK(publicKey)), kid: 'gw-1', alg: 'RS256', use: 'sig' };
        const verify = createGatewayJwtVerifier({
            certsUrl: 'https://gw.example/certs',
            authorize: { token: async () => 't', invalidate: () => undefined, fetchFn: async () => json({ keys: [jwk] }) }
        });
        const token = (expires: string | null, key = privateKey) => {
            const jwt = new SignJWT({}).setProtectedHeader({ alg: 'RS256', kid: 'gw-1' });
            return (expires ? jwt.setExpirationTime(expires) : jwt).sign(key);
        };
        return { verify, token };
    };

    it('accepts the token whatever the case of the word before it, or without one', async () => {
        const { verify, token } = await setup();
        const good = await token('5m');
        expect(await verify(`bearer ${good}`)).toBeNull();
        expect(await verify(good)).toBeNull();
    });

    it('still refuses everything that is not signed by the gateway and in date', async () => {
        const { verify, token } = await setup();
        const stranger = (await generateKeyPair('RS256')).privateKey;
        expect(await verify(undefined)).toBe('gateway_jwt_missing');
        expect(await verify('Bearer opaque')).toBe('gateway_jwt_malformed');
        expect(await verify(`Basic ${await token('5m')}`)).toBe('gateway_jwt_malformed');
        expect(await verify(await token('5m', stranger))).toBe('gateway_jwt_bad_signature');
        expect(await verify(`Bearer ${await token('-5m')}`)).toBe('gateway_jwt_expired');
        expect(await verify(`Bearer ${await token(null)}`)).toBe('gateway_jwt_wrong_claims');
        const none = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from('{"exp":9999999999}').toString('base64url')}.x`;
        expect(await verify(`Bearer ${none}`)).toBe('gateway_jwt_malformed');
    });
});
