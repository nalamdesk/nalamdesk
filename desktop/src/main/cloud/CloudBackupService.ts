import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { DeviceKeyStore } from '../services/DeviceKeyStore';
import { backupMessages, canonicalRecoveryCode, keyId, restoreKeyFromRecoveryCode } from './backupProtocol';
import { newSigningKey, protectPrivateKey, unprotectPrivateKey, type KeyPair } from './DeviceIdentity';
import { signMessage } from './requestSigning';
import { SignedCloudClient, type CloudResponse, type SigningIdentity } from './SignedCloudClient';

/**
 * Private backup of this clinic to NalamDesk Cloud. What goes up is the same
 * encrypted `.ndbackup` file kept on this computer, which only the clinic's
 * recovery code opens. Off until an admin turns it on.
 */

export type CloudBackupStatusCode = 'pending' | 'active' | 'revoked';

/** Kept in the vault. The upload key is wrapped by this computer's key store. */
interface SavedState {
    version: 1;
    backupId: string;
    status: CloudBackupStatusCode;
    replaced: boolean;
    clinicName: string;
    phone: string;
    uploadPublicKey: string;
    uploadPrivateProtected: string;
    /** Which recovery code the cloud can restore with (SecurityService.recoveryFingerprint). */
    codeFingerprint: string;
    lastUploadAt: string | null;
    lastError: string | null;
}

export interface CloudBackupStatus {
    /** False when this build has no backup service to talk to. */
    available: boolean;
    enabled: boolean;
    status: CloudBackupStatusCode | null;
    /**
     * Why uploads are stopped: the recovery code changed, this computer no
     * longer holds its upload key, or another computer took over the folder.
     */
    needs: 'recovery-code' | 'reconnect' | 'replaced' | null;
    clinicName: string | null;
    phone: string | null;
    lastUploadAt: string | null;
    lastError: string | null;
}

export interface CloudCopy {
    versionId: string;
    bytes: number;
    uploadedAt: number;
}

export interface CloudBackupVault {
    /** Whether `code` is this vault's current recovery code. */
    verifyRecoveryCode(code: string): Promise<boolean>;
    /** Changes whenever the recovery code does. Never reveals it. */
    recoveryFingerprint(): string;
}

export interface CloudBackupDeps {
    baseUrl: () => string | null;
    /** `read` answers null while the vault is closed. */
    state: { read(): string | null; write(value: string | null): void };
    keyStore: DeviceKeyStore;
    /** Not needed to list and download, which works before this computer has a vault. */
    vault?: CloudBackupVault;
    fetchFn?: typeof fetch;
    nowMs?: () => number;
}

const MAX_BYTES = 1024 * 1024 * 1024;
const TRANSFER_TIMEOUT_MS = 60 * 60 * 1000;
const OVERDUE_MS = 24 * 60 * 60 * 1000;

const MESSAGES: Record<string, string> = {
    rate_limited: 'Too many sign-ups from this network. Try again in an hour.',
    full: 'Cloud backup is not taking new clinics right now. Try again later.',
    revoked: 'Cloud backup was turned off for this clinic. Contact NalamDesk support.',
    pending: 'Waiting for NalamDesk to approve this clinic. Backups upload once approved.',
    replaced: 'Another computer now backs up to this clinic\'s folder. Turn cloud backup on again here to take it back.',
    too_large: 'This backup is larger than cloud backup accepts.',
    busy: 'Cloud backup is busy with another upload. The next backup tries again.',
    plan_required: 'Cloud backup needs a paid NalamDesk Cloud plan. Stored copies can still be restored.',
    daily_limit: 'The daily limit for cloud backup is used up. It resumes tomorrow.',
    unknown_key: 'No cloud backup was found for this recovery code.',
    key_in_use: 'This recovery code cannot be used for cloud backup. Make a new recovery code and try again.',
    code_not_added: 'The new recovery code could not be added. Contact NalamDesk support.',
    clock_skew: 'This computer\'s clock is wrong. Set the date and time, then try again.',
    no_such_copy: 'That copy is no longer stored.',
    storage_full: 'This clinic\'s cloud backup space is full. Older copies are removed after 30 days.',
    no_such_upload: 'The upload did not finish. The next backup tries again.',
    lapsed: 'NalamDesk did not confirm this clinic in time. Turn cloud backup off and on again to ask again.'
};

export class CloudBackupError extends Error {
    constructor(readonly code: string, message?: string) {
        super(message ?? MESSAGES[code] ?? `Cloud backup failed (${code}).`);
    }
}

function failure(response: CloudResponse): CloudBackupError {
    return new CloudBackupError(String(response.body?.error || `http_${response.status}`));
}

export class CloudBackupService {
    private readonly client: SignedCloudClient;
    private readonly fetchFn: typeof fetch;

    constructor(private readonly deps: CloudBackupDeps) {
        this.fetchFn = deps.fetchFn ?? fetch;
        this.client = new SignedCloudClient({
            baseUrl: () => deps.baseUrl(), identity: () => null, fetchFn: deps.fetchFn, nowMs: deps.nowMs
        });
    }

    status(): CloudBackupStatus {
        const state = this.load();
        return {
            available: !!this.deps.baseUrl(),
            enabled: !!state,
            status: state?.status ?? null,
            needs: state ? this.needs(state) : null,
            clinicName: state?.clinicName ?? null,
            phone: state?.phone ?? null,
            lastUploadAt: state?.lastUploadAt ?? null,
            lastError: state?.lastError ?? null
        };
    }

    /** The upload key, for billing (#404), which knows a clinic by its backup folder. */
    signingIdentity(): SigningIdentity | null {
        const state = this.load();
        return state && state.status !== 'revoked' && !state.replaced ? this.identity(state) : null;
    }

    /** True once an admin turned it on, so scheduled backups try to upload. */
    active(): boolean {
        return !!this.deps.baseUrl() && !!this.load();
    }

    /** True when the last upload is more than about a day old, or there is none. */
    overdue(): boolean {
        const last = Date.parse(this.load()?.lastUploadAt ?? '');
        return !Number.isFinite(last) || this.client.now() - last > OVERDUE_MS;
    }

    /**
     * Turns cloud backup on, or brings it back after a new recovery code or a
     * move to another computer. The current recovery code proves the clinic
     * holds what it needs to restore.
     */
    async enable(input: { recoveryCode: unknown; clinicName: unknown; phone: unknown }): Promise<CloudBackupStatus> {
        const code = canonicalRecoveryCode(input.recoveryCode);
        if (!code || !await this.vault().verifyRecoveryCode(code)) {
            throw new CloudBackupError('wrong_code', 'That is not this clinic\'s current recovery code.');
        }
        const clinicName = String(input.clinicName ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 120);
        const phone = String(input.phone ?? '').trim();
        if (!clinicName) throw new CloudBackupError('bad_request', 'Enter the clinic name.');
        if (!/^\+?[\d ()-]{7,20}$/.test(phone)) throw new CloudBackupError('bad_request', 'Enter a phone number we can reach the clinic on.');

        const state = this.load();
        if (state && this.uploadKey(state) && !state.replaced && state.status !== 'revoked') {
            try {
                await this.register(state, code);
                return this.status();
            } catch (error) {
                // A request nobody approved in time is sent again, below.
                if (!['lapsed', 'unknown_key'].includes((error as CloudBackupError).code)) throw error;
            }
        }

        const restore = restoreKeyFromRecoveryCode(code);
        const upload = newSigningKey();
        const uploadPrivateProtected = protectPrivateKey(this.deps.keyStore, upload.privateKey);
        const send = () => {
            const body = {
                restorePublicKey: restore.publicKey, uploadPublicKey: upload.publicKey, clinicName, phone,
                timestamp: String(this.client.now())
            };
            const message = backupMessages.enrol(body);
            return this.client.plain('backup', 'POST', '/backup/enrol', {
                ...body,
                restoreSignature: signMessage(restore.privateKey, message),
                uploadSignature: signMessage(upload.privateKey, message)
            });
        };
        let response = await send();
        if (this.client.adjustClock(response)) response = await send();
        if (response.status !== 200 && response.status !== 201) throw failure(response);
        this.save({
            version: 1,
            backupId: String(response.body.backupId),
            status: response.body.status,
            replaced: false,
            clinicName,
            phone,
            uploadPublicKey: upload.publicKey,
            uploadPrivateProtected,
            codeFingerprint: this.vault().recoveryFingerprint(),
            lastUploadAt: response.body.lastUploadAt ? new Date(response.body.lastUploadAt).toISOString() : null,
            lastError: null
        });
        return this.status();
    }

    /**
     * Registers a new recovery code, right after the clinic confirms it. Does
     * nothing when cloud backup is off.
     */
    async addRecoveryCode(recoveryCode: string): Promise<void> {
        const state = this.load();
        const code = canonicalRecoveryCode(recoveryCode);
        if (!state || !code || !this.deps.baseUrl() || this.needs(state) === 'reconnect') return;
        if (!await this.vault().verifyRecoveryCode(code)) return;
        await this.register(state, code);
    }

    /** Asks the cloud whether the clinic is approved and still the uploader. */
    async refresh(): Promise<CloudBackupStatus> {
        const state = this.load();
        const identity = state && this.identity(state);
        if (state && identity && this.deps.baseUrl()) {
            const response = await this.client.withIdentity(identity).signed('backup', 'GET', '/backup/status');
            if (response.status !== 200) throw failure(response);
            this.update({ status: response.body.status, replaced: !!response.body.replaced });
        }
        return this.status();
    }

    /** Stops uploading from this computer. Copies already stored are not touched. */
    disable(): CloudBackupStatus {
        this.deps.state.write(null);
        return this.status();
    }

    /**
     * Uploads one backup file. Returns false when nothing was sent because the
     * clinic is still waiting for approval.
     */
    async uploadFile(filePath: string): Promise<boolean> {
        try {
            let state = this.load();
            if (!state) return false;
            if (state.status !== 'active') {
                await this.refresh();
                state = this.load()!;
                if (state.status === 'pending') return false;
                if (state.status === 'revoked') throw new CloudBackupError('revoked');
            }
            const needs = this.needs(state);
            if (needs === 'recovery-code') {
                throw new CloudBackupError('new_code', 'The recovery code changed. Enter the new code under cloud backup to resume it.');
            }
            if (needs === 'replaced') throw new CloudBackupError('replaced');
            const identity = this.identity(state);
            if (!identity) {
                throw new CloudBackupError('reconnect', 'This computer cannot use its old upload key. Turn cloud backup on again with the recovery code.');
            }
            await this.send(identity, filePath);
            this.update({ lastUploadAt: new Date(this.client.now()).toISOString(), lastError: null });
            return true;
        } catch (error) {
            this.update({ lastError: (error as Error).message });
            throw error;
        }
    }

    /** The clinic's stored copies, newest first. Needs only the recovery code. */
    async listCopies(recoveryCode: unknown): Promise<CloudCopy[]> {
        const response = await this.asRestorer(recoveryCode, 'GET', '/backup/copies');
        return (response.body.copies as CloudCopy[]).map(({ versionId, bytes, uploadedAt }) => ({ versionId, bytes, uploadedAt }));
    }

    /** Writes one stored copy to `destination`, still encrypted. */
    async download(recoveryCode: unknown, versionId: string, destination: string): Promise<void> {
        const response = await this.asRestorer(recoveryCode, 'POST', '/backup/copies/download', { versionId });
        const expected = Number(response.body.bytes);
        if (!Number.isSafeInteger(expected) || expected < 1 || expected > MAX_BYTES) throw new CloudBackupError('too_large');
        const partial = `${destination}.download`;
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        try {
            const res = await this.transfer(String(response.body.url), { method: 'GET' });
            if (!res.ok || !res.body) throw new CloudBackupError(`download_${res.status}`);
            const file = await fs.promises.open(partial, 'w', 0o600);
            let written = 0;
            try {
                for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
                    written += chunk.length;
                    if (written > expected) throw new CloudBackupError('download_size');
                    await file.writeFile(chunk);
                }
                await file.sync();
            } finally {
                await file.close();
            }
            if (written !== expected) throw new CloudBackupError('download_size');
            fs.renameSync(partial, destination);
        } finally {
            fs.rmSync(partial, { force: true });
        }
    }

    private async asRestorer(recoveryCode: unknown, method: string, route: string, body?: unknown): Promise<CloudResponse> {
        const code = canonicalRecoveryCode(recoveryCode);
        if (!code) throw new CloudBackupError('wrong_code', 'A recovery code is 32 letters and digits (0-9, A-F).');
        const key = restoreKeyFromRecoveryCode(code);
        const response = await this.client.withIdentity(this.asIdentity(key)).signed('backup', method, route, body);
        if (response.status !== 200) throw failure(response);
        return response;
    }

    private asIdentity(key: KeyPair): SigningIdentity {
        return { deviceId: keyId(key.publicKey), hipId: '', privateKey: key.privateKey };
    }

    private async register(state: SavedState, code: string): Promise<void> {
        const restore = restoreKeyFromRecoveryCode(code);
        const identity = this.identity(state)!;
        const send = () => {
            const body = { restorePublicKey: restore.publicKey, timestamp: String(this.client.now()) };
            const message = backupMessages.addCode({ backupId: state.backupId, ...body });
            return this.client.withIdentity(identity).signed('backup', 'POST', '/backup/recovery-codes',
                { ...body, restoreSignature: signMessage(restore.privateKey, message) });
        };
        const response = await send();
        if (response.status !== 200) {
            const error = failure(response);
            if (error.code === 'replaced') this.update({ replaced: true });
            this.update({ lastError: error.message });
            throw error;
        }
        this.update({ codeFingerprint: this.vault().recoveryFingerprint(), lastError: null });
    }

    private async send(identity: SigningIdentity, filePath: string): Promise<void> {
        const size = fs.statSync(filePath).size;
        if (size > MAX_BYTES) throw new CloudBackupError('too_large');
        const hash = crypto.createHash('sha256');
        for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk as Buffer);
        const response = await this.client.withIdentity(identity)
            .signed('backup', 'POST', '/backup/uploads', { size, sha256: hash.digest('base64') });
        if (response.status !== 200) {
            const error = failure(response);
            if (error.code === 'replaced') this.update({ replaced: true });
            if (error.code === 'revoked') this.update({ status: 'revoked' });
            throw error;
        }
        const res = await this.transfer(String(response.body.url), {
            method: 'PUT',
            headers: response.body.headers,
            body: await fs.openAsBlob(filePath)
        });
        if (!res.ok) throw new CloudBackupError(`upload_${res.status}`, `The backup could not be uploaded (HTTP ${res.status}).`);
        // The cloud keeps it as a copy only now.
        const kept = await this.client.withIdentity(identity)
            .signed('backup', 'POST', '/backup/uploads/complete', { uploadId: String(response.body.uploadId) });
        if (kept.status !== 200) throw failure(kept);
    }

    /** A storage link from the cloud. Only HTTPS, or a local test server. */
    private async transfer(link: string, init: RequestInit): Promise<Response> {
        const url = new URL(link);
        const local = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
        if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) throw new CloudBackupError('bad_link');
        try {
            return await this.fetchFn(link, { ...init, redirect: 'error', signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS) });
        } catch (error) {
            throw new CloudBackupError('network', `Could not reach cloud backup storage: ${(error as Error).message}`);
        }
    }

    private vault(): CloudBackupVault {
        if (!this.deps.vault) throw new Error('VAULT_LOCKED');
        return this.deps.vault;
    }

    private needs(state: SavedState): CloudBackupStatus['needs'] {
        if (!this.uploadKey(state)) return 'reconnect';
        if (state.replaced) return 'replaced';
        if (this.deps.vault && this.deps.vault.recoveryFingerprint() !== state.codeFingerprint) return 'recovery-code';
        return null;
    }

    private uploadKey(state: SavedState): crypto.KeyObject | null {
        try {
            return unprotectPrivateKey(this.deps.keyStore, state.uploadPrivateProtected, state.uploadPublicKey);
        } catch {
            return null;
        }
    }

    private identity(state: SavedState): SigningIdentity | null {
        const privateKey = this.uploadKey(state);
        return privateKey ? { deviceId: keyId(state.uploadPublicKey), hipId: '', privateKey } : null;
    }

    private load(): SavedState | null {
        const raw = this.deps.state.read();
        if (!raw) return null;
        try {
            const state = JSON.parse(raw) as SavedState;
            return state.version === 1 && state.backupId && state.uploadPublicKey ? state : null;
        } catch {
            return null;
        }
    }

    private save(state: SavedState): void {
        this.deps.state.write(JSON.stringify(state));
    }

    /** Changes saved fields, unless cloud backup was turned off meanwhile. */
    private update(patch: Partial<SavedState>): void {
        const state = this.load();
        if (state) this.save({ ...state, ...patch });
    }
}
