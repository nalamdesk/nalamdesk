import * as crypto from 'node:crypto';
import { createLocalJWKSet, createRemoteJWKSet, jwtVerify, type JSONWebKeySet, type JWTVerifyGetKey } from 'jose';

export interface GatewayJwtOptions {
    /** JWKS URL the gateway signs callbacks with. */
    certsUrl: string;
    /** Expected `iss`; enforced when set. Confirm the v3 value with NHA (#152). */
    issuer?: string;
    /** Test hook: supply keys directly instead of fetching the JWKS. */
    keys?: JWTVerifyGetKey;
    /**
     * The v3 certs endpoint answers 401 without a gateway session token
     * (confirmed live against the sandbox, #152). When set, the JWKS is
     * fetched with this bearer token instead of anonymously.
     */
    authorize?: AuthorizedJwksSource;
}

export interface AuthorizedJwksSource {
    token: () => Promise<string>;
    /** Drops a cached token after the certs endpoint answers 401. */
    invalidate: () => void;
    /** Sent as X-CM-ID, as on every other gateway call. */
    cmId?: string;
    fetchFn?: (input: string, init?: RequestInit) => Promise<Response>;
    nowMs?: () => number;
}

const JWKS_CACHE_MS = 10 * 60 * 1000;
const JWKS_COOLDOWN_MS = 30 * 1000;

/**
 * A key resolver over a JWKS that needs the vendor's gateway token. The set
 * is cached for ten minutes; an unknown `kid` refetches it at most every
 * thirty seconds, so a rotated key is picked up without a redeploy.
 */
export function authorizedJwks(certsUrl: string, source: AuthorizedJwksSource): JWTVerifyGetKey {
    const fetchFn = source.fetchFn ?? fetch;
    const nowMs = source.nowMs ?? Date.now;
    let cached: { resolve: JWTVerifyGetKey; at: number } | null = null;
    let inflight: Promise<JWTVerifyGetKey> | null = null;

    const download = async (): Promise<JWTVerifyGetKey> => {
        const get = async () => fetchFn(certsUrl, {
            headers: {
                Authorization: `Bearer ${await source.token()}`,
                Accept: 'application/json',
                'REQUEST-ID': crypto.randomUUID(),
                TIMESTAMP: new Date(nowMs()).toISOString(),
                ...(source.cmId ? { 'X-CM-ID': source.cmId } : {})
            },
            signal: AbortSignal.timeout(5_000)
        });
        let response = await get();
        if (response.status === 401) {
            await response.body?.cancel();
            source.invalidate();
            response = await get();
        }
        if (!response.ok) throw new Error(`gateway_certs_unavailable:${response.status}`);
        const resolve = createLocalJWKSet(await response.json() as JSONWebKeySet);
        cached = { resolve, at: nowMs() };
        return resolve;
    };
    const load = (): Promise<JWTVerifyGetKey> => {
        if (!inflight) inflight = download().finally(() => { inflight = null; });
        return inflight;
    };

    return async (header, token) => {
        const current = cached && nowMs() - cached.at < JWKS_CACHE_MS ? cached.resolve : await load();
        try {
            return await current(header, token);
        } catch (error) {
            const noMatch = (error as { code?: string })?.code === 'ERR_JWKS_NO_MATCHING_KEY';
            if (!noMatch || !cached || nowMs() - cached.at < JWKS_COOLDOWN_MS) throw error;
            return (await load())(header, token);
        }
    };
}

/** Why a callback's token was refused. For the request log only: the caller is never told. */
export type GatewayJwtRefusal =
    | 'gateway_jwt_missing'
    | 'gateway_jwt_malformed'
    | 'gateway_jwt_expired'
    | 'gateway_jwt_unknown_key'
    | 'gateway_jwt_bad_signature'
    | 'gateway_jwt_wrong_claims'
    | `gateway_jwt_keys_unavailable${string}`;

/** Null when the token is good. */
export type GatewayJwtVerifier = (authorization: string | undefined) => Promise<GatewayJwtRefusal | null>;

const REFUSALS: Record<string, GatewayJwtRefusal> = {
    ERR_JWT_EXPIRED: 'gateway_jwt_expired',
    ERR_JWT_CLAIM_VALIDATION_FAILED: 'gateway_jwt_wrong_claims',
    ERR_JWS_SIGNATURE_VERIFICATION_FAILED: 'gateway_jwt_bad_signature',
    ERR_JWKS_NO_MATCHING_KEY: 'gateway_jwt_unknown_key',
    ERR_JWKS_MULTIPLE_MATCHING_KEYS: 'gateway_jwt_unknown_key',
    ERR_JOSE_ALG_NOT_ALLOWED: 'gateway_jwt_malformed',
    ERR_JOSE_NOT_SUPPORTED: 'gateway_jwt_malformed',
    ERR_JWS_INVALID: 'gateway_jwt_malformed',
    ERR_JWT_INVALID: 'gateway_jwt_malformed'
};

/** What kept the keys from us, such as `gateway_certs_unavailable:403`. Only our own short codes and error names get through. */
function unavailable(error: unknown): GatewayJwtRefusal {
    const { message, code, name } = (error ?? {}) as { message?: string; code?: string; name?: string };
    const why = [message, code, name].find((value) => typeof value === 'string' && /^[A-Za-z_]+(:\d{3})?$/.test(value));
    return `gateway_jwt_keys_unavailable${why ? `:${why}` : ''}`;
}

/**
 * Verifies the bearer JWT ABDM puts on every callback: signature against the
 * gateway's published keys, expiry, and issuer when configured. Anything
 * missing or malformed is a plain rejection; nothing about the failure is
 * echoed to the caller. The word before the token may be in any case, or
 * absent: the signature is what proves the caller.
 */
export function createGatewayJwtVerifier(options: GatewayJwtOptions): GatewayJwtVerifier {
    const keys = options.keys ?? (options.authorize ? authorizedJwks(options.certsUrl, options.authorize) : createRemoteJWKSet(new URL(options.certsUrl), {
        cacheMaxAge: 10 * 60 * 1000,
        cooldownDuration: 30 * 1000,
        timeoutDuration: 5 * 1000
    }));
    return async (authorization) => {
        const value = String(authorization || '').trim();
        if (!value) return 'gateway_jwt_missing';
        const match = /^(?:Bearer\s+)?([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i.exec(value);
        if (!match) return 'gateway_jwt_malformed';
        try {
            await jwtVerify(match[1] as string, keys, {
                algorithms: ['RS256', 'RS384', 'RS512', 'PS256', 'ES256'],
                requiredClaims: ['exp'],
                clockTolerance: 30,
                ...(options.issuer ? { issuer: options.issuer } : {})
            });
            return null;
        } catch (error) {
            return REFUSALS[(error as { code?: string })?.code ?? ''] ?? unavailable(error);
        }
    };
}
