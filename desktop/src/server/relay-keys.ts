// The keys remote access gives a server, and when a server's keys are replaced
// (docs/architecture/remote-access-relay.md). They are kept in the encrypted
// database, so a restore on another computer keeps the clinic's name and the
// computers that joined through it.

import * as crypto from 'node:crypto';
import { TLS_SECRET, type ServerAuthStore } from './auth-store';
import type { SqlHandle } from './auth-store';
import { generateSelfSignedCertificate, NEW_CERTIFICATE } from './tls';

/** The clinic's SSH key: its name at a relay follows from it. */
export const RELAY_SSH_SECRET = 'relay_ssh_key';
/** The certificate and key the server uses for TLS through a relay. */
export const RELAY_TLS_SECRET = 'relay_tls_certificate';
/** When keys were last replaced, so that a restore cannot bring the old ones back. */
export const KEYS_REPLACED_SECRET = 'keys_replaced_at';

const KEY_SECRETS = [TLS_SECRET, RELAY_SSH_SECRET, RELAY_TLS_SECRET, KEYS_REPLACED_SECRET];

export interface RelayKeys {
    /** Ed25519 private key, PKCS#8 PEM. */
    sshKey: string;
    tls: { cert: string; key: string };
}

export function readRelayKeys(store: ServerAuthStore): RelayKeys | null {
    const sshKey = store.readSecret(RELAY_SSH_SECRET);
    const tls = store.readSecret(RELAY_TLS_SECRET);
    if (!sshKey || !tls) return null;
    return { sshKey, tls: JSON.parse(tls) as RelayKeys['tls'] };
}

function newRelayKeys(store: ServerAuthStore): RelayKeys {
    const sshKey = crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const { cert, key } = generateSelfSignedCertificate({ hostnames: ['nalamdesk-relay'] });
    store.writeSecret(RELAY_SSH_SECRET, sshKey);
    store.writeSecret(RELAY_TLS_SECRET, JSON.stringify({ cert, key }));
    return { sshKey, tls: { cert, key } };
}

/**
 * The relay keys, made when remote access is first turned on. A hosted server
 * never has any: we hold its recovery code, so we could later pose as it.
 */
export function ensureRelayKeys(store: ServerAuthStore, options: { hosted: boolean }): RelayKeys {
    if (options.hosted) throw new Error('A hosted server has no remote-access keys.');
    return readRelayKeys(store) ?? newRelayKeys(store);
}

/**
 * For when an old backup and its recovery code may be in other hands: a new
 * certificate at the next start, new relay keys if it had any, and everyone
 * is signed out.
 */
export function replaceServerKeys(store: ServerAuthStore, now: number = Date.now()): void {
    store.transaction(() => {
        const hadRelayKeys = !!readRelayKeys(store);
        store.writeSecret(TLS_SECRET, NEW_CERTIFICATE);
        if (hadRelayKeys) newRelayKeys(store);
        store.endAllAccess('keys_replaced');
        store.writeSecret(KEYS_REPLACED_SECRET, String(now));
    });
}

/**
 * Run by a hosted server, which ends TLS at our proxy and needs none of these.
 * A clinic's keys do not stay where we could read them, and it gets new ones
 * when it moves back to its own computer.
 */
export function forgetKeysForHosting(store: ServerAuthStore, now: number = Date.now()): void {
    if (store.readSecret(TLS_SECRET) === NEW_CERTIFICATE
        && !store.readSecret(RELAY_SSH_SECRET) && !store.readSecret(RELAY_TLS_SECRET)) return;
    store.transaction(() => {
        store.writeSecret(TLS_SECRET, NEW_CERTIFICATE);
        store.deleteSecret(RELAY_SSH_SECRET);
        store.deleteSecret(RELAY_TLS_SECRET);
        store.writeSecret(KEYS_REPLACED_SECRET, String(now));
    });
}

export interface ReplacedKeys {
    at: number;
    secrets: { name: string; value: string | null }[];
}

function readValue(db: SqlHandle, name: string): string | null {
    return db.prepare('SELECT value FROM server_secrets WHERE name = ?').get(name)?.value ?? null;
}

function hasSecrets(db: SqlHandle): boolean {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'server_secrets'").get();
}

/** Read from the live database just before a restore replaces it; null when its keys were never replaced. */
export function replacedKeys(db: SqlHandle): ReplacedKeys | null {
    if (!hasSecrets(db)) return null;
    const at = Number(readValue(db, KEYS_REPLACED_SECRET));
    if (!at) return null;
    return { at, secrets: KEY_SECRETS.map((name) => ({ name, value: readValue(db, name) })) };
}

/** A backup made before the keys were replaced must not bring the old ones back. */
export function keepReplacedKeys(db: SqlHandle, live: ReplacedKeys | null, now: number = Date.now()): void {
    if (!live || !hasSecrets(db) || Number(readValue(db, KEYS_REPLACED_SECRET)) >= live.at) return;
    db.transaction(() => {
        for (const { name, value } of live.secrets) {
            if (value === null) db.prepare('DELETE FROM server_secrets WHERE name = ?').run(name);
            else db.prepare('INSERT OR REPLACE INTO server_secrets (name, value, created_at) VALUES (?, ?, ?)').run(name, value, now);
        }
    })();
}
