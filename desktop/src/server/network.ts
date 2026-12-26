// Network configuration for NalamDesk Server (#193): turns the server's
// config (environment variables today) into ApiServer options, and issues
// join codes for the `join-code` CLI and the admin API.
//
//   NALAMDESK_TLS_CERT / NALAMDESK_TLS_KEY  operator certificate and key (PEM files)
//   NALAMDESK_TLS=proxy                     TLS ends at a reverse proxy in front;
//                                           serve plain HTTP and trust X-Forwarded-*
//   NALAMDESK_PUBLIC_HOSTNAMES              extra names/IPs for the self-signed certificate
//
// A server that starts locked (NALAMDESK_KEY_PROVIDER=clinic) needs one of the
// first two: its own certificate is kept in the database it cannot read yet.

import * as crypto from 'node:crypto';
import { createDeviceKey, deviceKeyScalar, devicePublicKey, devicePublicKeyHash } from '../shared/device-key';
import { formatJoinLink } from '../shared/join-link';
import { base32Encode, formatJoinCode, JOIN_SECRET_LENGTH } from '../shared/join-code';
import { loadOrCreateTls, TlsMaterial, TlsVault } from './tls';
import type { ServerAuthStore, SessionPolicy } from './auth-store';
import type { LoginLimiter } from './rate-limit';
import type { ServerLock } from './server-lock';
import type { AccountOptions } from './account-routes';
import { PUBLIC_DEMO_USERNAME } from './public-demo';

export interface ApiServerOptions {
    /** Serve HTTPS with this certificate. */
    tls?: TlsMaterial | null;
    /** False in a build without ABDM (shared/features.ts): its calls are refused. */
    abdm?: boolean;
    /** TLS is terminated by a reverse proxy; trust its forwarded headers. */
    behindProxy?: boolean;
    /** Only joined computers may sign in (NalamDesk Server). */
    requireDevice?: boolean;
    /** The public demo: sign-in with no password, as this user only. */
    publicDemo?: { username: string };
    /** The server stores no vault key: only hello and unlock answer until it is unlocked. */
    lock?: ServerLock;
    /** Password and recovery code changes over the API (NalamDesk Server, which is never plain HTTP to a client). */
    accounts?: AccountOptions;
    /** Access token lifetime; clients refresh before it ends. */
    accessTokenTtlSec?: number;
    sessionPolicy?: SessionPolicy;
    joinCodeTtlMs?: number;
    loginLimiter?: LoginLimiter;
    now?: () => number;
}

/** Fingerprint prefix meaning "no pin: verify the certificate against system CAs". */
export const NO_PIN_FINGERPRINT = '0'.repeat(64);

export const DEFAULT_JOIN_CODE_TTL_MS = 15 * 60_000;

export interface BuildNetworkOptionsInput {
    dataDir: string;
    env?: NodeJS.ProcessEnv;
    /** Keeps the self-signed certificate in the database (and so in backups). */
    tlsVault?: TlsVault;
    /** The database stays closed until the clinic unlocks it, so no certificate can be read from it. */
    startsLocked?: boolean;
}

/** Options for the headless server: HTTPS only, joined computers only. */
export function buildNetworkOptions({ dataDir, env = process.env, tlsVault, startsLocked }: BuildNetworkOptionsInput): ApiServerOptions {
    const behindProxy = String(env['NALAMDESK_TLS'] ?? '').toLowerCase() === 'proxy';
    const hostnames = String(env['NALAMDESK_PUBLIC_HOSTNAMES'] ?? '').split(',').map((h) => h.trim()).filter(Boolean);
    const certFile = env['NALAMDESK_TLS_CERT'] || undefined;
    const keyFile = env['NALAMDESK_TLS_KEY'] || undefined;
    // Making a certificate here instead would unpair every joined computer.
    if (startsLocked && !behindProxy && !certFile && !keyFile) {
        throw new Error('NALAMDESK_KEY_PROVIDER=clinic needs NALAMDESK_TLS=proxy, or NALAMDESK_TLS_CERT and NALAMDESK_TLS_KEY. ' +
            'A self-signed certificate is kept in the database, which stays locked until the clinic unlocks it.');
    }
    const tls = behindProxy
        ? null
        : loadOrCreateTls({
            dataDir,
            certFile,
            keyFile,
            hostnames,
            vault: tlsVault
        });
    // The public demo clinic: anyone may sign in as its doctor, from any browser.
    const publicDemo = env['NALAMDESK_DEMO'] === '1' ? { username: PUBLIC_DEMO_USERNAME } : undefined;
    return { tls, behindProxy, requireDevice: !publicDemo, publicDemo };
}

/** The fingerprint a join code carries for this server's certificate. */
export function joinFingerprint(options: Pick<ApiServerOptions, 'tls'>): string {
    // Only a self-signed certificate is pinned. Operator certificates (and
    // proxies, whose certificate the server cannot see) are verified against
    // the system's trusted CAs, and keep working across renewals.
    return options.tls?.selfSigned ? options.tls.fingerprint256 : NO_PIN_FINGERPRINT;
}

export function generateJoinSecret(): string {
    return base32Encode(crypto.randomBytes(5)).slice(0, JOIN_SECRET_LENGTH);
}

export interface IssuedJoinCode {
    code: string;
    expiresAt: number;
    deviceName: string | null;
}

/** Issues a one-time join code; shared by the admin API and the `join-code` CLI. */
export function issueJoinCode(
    store: ServerAuthStore,
    options: Pick<ApiServerOptions, 'tls'>,
    input: { createdBy: number | null; deviceName?: string | null; ttlMs?: number } = { createdBy: null }
): IssuedJoinCode {
    const secret = generateJoinSecret();
    const deviceName = input.deviceName ? String(input.deviceName).trim().slice(0, 100) || null : null;
    const { expiresAt } = store.issueJoinCode({
        secret,
        createdBy: input.createdBy,
        deviceName,
        ttlMs: input.ttlMs ?? DEFAULT_JOIN_CODE_TTL_MS
    });
    return { code: formatJoinCode(secret, joinFingerprint(options)), expiresAt, deviceName };
}

export interface IssuedJoinLink {
    link: string;
    expiresAt: number;
    deviceName: string | null;
}

/** A link for one computer to join through the relay, where the clinic is `relay.host`. */
export function issueJoinLink(
    store: ServerAuthStore,
    relay: { host: string; certificate: string },
    input: { createdBy: number | null; deviceName?: string | null; ttlMs?: number } = { createdBy: null }
): IssuedJoinLink {
    const oneTime = createDeviceKey();
    const deviceName = input.deviceName ? String(input.deviceName).trim().slice(0, 100) || null : null;
    const { expiresAt } = store.issueJoinLink({
        clientKeySha256: devicePublicKeyHash(devicePublicKey(oneTime))!,
        createdBy: input.createdBy,
        deviceName,
        ttlMs: input.ttlMs ?? DEFAULT_JOIN_CODE_TTL_MS
    });
    const serverKey = new crypto.X509Certificate(relay.certificate).publicKey.export({ type: 'spki', format: 'der' });
    const link = formatJoinLink({
        host: relay.host,
        serverKey: crypto.createHash('sha256').update(serverKey).digest('base64url'),
        oneTimeKey: deviceKeyScalar(oneTime)
    });
    return { link, expiresAt, deviceName };
}
