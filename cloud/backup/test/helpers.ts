import * as crypto from 'node:crypto';
import { ed25519PublicKeyRaw, signRequest } from '@nalamdesk/cloud-shared';
import { createBackupApp } from '../src/app.js';
import { MemoryBackupStorage, MemoryBackupStore } from '../src/memory.js';
import { backupMessages, keyId } from '../src/protocol.js';

export const NOW = Date.UTC(2026, 11, 23, 10, 0, 0);
const BASE = 'http://backup.test';

export function keyPair() {
    const { privateKey } = crypto.generateKeyPairSync('ed25519');
    const publicKey = ed25519PublicKeyRaw(privateKey);
    return { privateKey, publicKey, keyId: keyId(publicKey) };
}
export type Pair = ReturnType<typeof keyPair>;

export function setup(options: { autoApprove?: boolean; storageBase?: string } = {}) {
    const store = new MemoryBackupStore();
    const storage = new MemoryBackupStorage(options.storageBase ?? BASE);
    const clock = { now: NOW };
    const app = createBackupApp({ store, storage, autoApprove: options.autoApprove ?? false, nowMs: () => clock.now, logger: () => {} });

    const sign = (message: string, key: Pair) => crypto.sign(null, Buffer.from(message), key.privateKey).toString('base64url');

    async function enrol(restore: Pair, upload: Pair, extra: { clinicName?: string; phone?: string; ip?: string; signWith?: Pair } = {}) {
        const body = {
            restorePublicKey: restore.publicKey, uploadPublicKey: upload.publicKey,
            clinicName: extra.clinicName ?? 'Sunrise Clinic', phone: extra.phone ?? '+91 90000 00001', timestamp: String(clock.now)
        };
        const message = backupMessages.enrol(body);
        const res = await app.request(`${BASE}/backup/enrol`, {
            method: 'POST', headers: { 'x-nd-viewer-ip': extra.ip ?? '10.0.0.1' },
            body: JSON.stringify({ ...body, restoreSignature: sign(message, extra.signWith ?? restore), uploadSignature: sign(message, upload) })
        });
        return { status: res.status, body: await res.json() as any };
    }

    async function call(key: Pair, method: string, path: string, body?: unknown, tweak: (h: Record<string, string>) => void = () => {}) {
        const encoded = body === undefined ? new Uint8Array() : Buffer.from(JSON.stringify(body));
        const headers = signRequest({ privateKey: key.privateKey, deviceId: key.keyId, audience: 'backup', method, path, body: encoded, nowMs: clock.now });
        tweak(headers);
        const res = await app.request(`${BASE}${path}`, { method, headers, ...(body === undefined ? {} : { body: encoded }) });
        return { status: res.status, body: await res.json() as any, headers };
    }

    /** Asks for a link and uploads the bytes to it, as the desktop does. */
    async function upload(key: Pair, data: Uint8Array) {
        const sha256 = crypto.createHash('sha256').update(data).digest('base64');
        const link = await call(key, 'POST', '/backup/uploads', { size: data.length, sha256 });
        if (link.status !== 200) return link;
        const put = await storage.handle('PUT', link.body.url, data);
        return { ...link, status: put.status };
    }

    async function approve(restore: Pair) {
        const key = await store.getKey(restore.keyId);
        await store.setStatus(key!.backupId, 'active', clock.now);
        return key!.backupId;
    }

    return { app, store, storage, clock, sign, enrol, call, upload, approve, BASE };
}
