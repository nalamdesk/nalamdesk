import * as crypto from 'node:crypto';
import { CloudUnavailableError, type AbdmRelaySend, type AbdmRequestHeaders } from '../cloud/SignedCloudClient';

export type AbdmUpstream = 'abha' | 'gateway';

export interface AbdmRelayDeps {
    getSettings?: () => any;
    /** Signed calls through the relay as the paired facility; null before pairing. */
    relay?: () => AbdmRelaySend | null;
    /** The paired HFR ID, shown in Settings; null before pairing. */
    pairedHfrId?: () => string | null;
    nowMs?: () => number;
    /** Waits between retries; tests pass one that resolves at once. */
    sleep?: (ms: number) => Promise<void>;
}

/**
 * The relay runs at most a couple of requests in flight per clinic and
 * answers HTTP 429 beyond that (and to bursts over its per-device rate).
 * Right after login the app makes several ABDM calls at once, so calls are
 * queued to this many at a time, and a 429 is tried again after a pause: the
 * relay refuses such a request before it reaches ABDM, so a retry is safe.
 * A daily quota refusal is not retried: it lasts until midnight.
 */
export const RELAY_MAX_IN_FLIGHT = 2;
export const RELAY_RETRY_DELAYS_MS = [500, 1500];

export interface AbdmConnectionStatus {
    mode: 'mock' | 'relay';
    paired: boolean;
    /** The HFR ID this computer is paired as; it is also the HIP ID the relay sends. */
    hfr_id: string | null;
    /** An admin chose the mock gateway even though the computer is paired. */
    forced_mock: boolean;
}

// The relay's own certificate route, used as a harmless connectivity probe.
const PROBE_PATH = '/v3/profile/public/certificate';

/**
 * ABDM through the NalamDesk relay (#160). The clinic computer holds no ABDM
 * credentials: the relay adds the vendor token and the facility headers to
 * every signed call. Until this computer is paired, or when an admin turns
 * the mock gateway on for offline work, the ABDM flows run against an
 * in-process mock shaped like the sandbox, clearly labeled.
 */
export class AbdmRelayService {
    private inFlight = 0;
    private readonly waiting: Array<() => void> = [];

    constructor(private readonly deps: AbdmRelayDeps = {}) { }

    /** Runs work once fewer than RELAY_MAX_IN_FLIGHT relay calls are running, in arrival order. */
    private async queued<T>(work: () => Promise<T>): Promise<T> {
        if (this.inFlight >= RELAY_MAX_IN_FLIGHT) {
            await new Promise<void>((resolve) => this.waiting.push(resolve));
        } else {
            this.inFlight++;
        }
        try {
            return await work();
        } finally {
            const next = this.waiting.shift();
            // Hand the slot straight to the next caller; free it only when none waits.
            if (next) next(); else this.inFlight--;
        }
    }

    private sleep(ms: number): Promise<void> {
        return this.deps.sleep ? this.deps.sleep(ms) : new Promise((resolve) => setTimeout(resolve, ms));
    }

    private get settings(): any {
        try {
            return this.deps.getSettings?.() || {};
        } catch {
            return {};
        }
    }

    private nowMs(): number {
        return this.deps.nowMs ? this.deps.nowMs() : Date.now();
    }

    private forcedMock(): boolean {
        const value = this.settings.abdm_mock;
        return value === 1 || value === true;
    }

    private sender(): AbdmRelaySend | null {
        try {
            return this.deps.relay?.() ?? null;
        } catch {
            return null;
        }
    }

    isMockMode(): boolean {
        return this.forcedMock() || !this.sender();
    }

    status(): AbdmConnectionStatus {
        const paired = !!this.sender();
        let hfrId: string | null = null;
        try {
            hfrId = paired ? this.deps.pairedHfrId?.() ?? null : null;
        } catch {
            hfrId = null;
        }
        const forced = this.forcedMock();
        return { mode: forced || !paired ? 'mock' : 'relay', paired, hfr_id: hfrId, forced_mock: forced };
    }

    /**
     * One ABDM call through the relay. Resolves with the JSON body of a 2xx
     * answer; anything else throws a message fit for the front desk.
     */
    async send(upstream: AbdmUpstream, method: 'GET' | 'POST', path: string, body?: unknown, headers?: AbdmRequestHeaders): Promise<any> {
        const send = this.sender();
        if (!send) throw new Error('This computer is not paired with NalamDesk Cloud, so ABDM is in mock mode.');
        const payload = method === 'GET' ? undefined : body ?? {};
        const once = async (): Promise<Awaited<ReturnType<AbdmRelaySend>>> => {
            try {
                return await this.queued(() => (headers
                    ? send(method, `/abdm/${upstream}${path}`, payload, headers)
                    : send(method, `/abdm/${upstream}${path}`, payload)));
            } catch (error) {
                if (error instanceof CloudUnavailableError) throw new Error(`ABDM relay is unreachable: ${error.message}`);
                throw error;
            }
        };
        let response = await once();
        for (const delay of RELAY_RETRY_DELAYS_MS) {
            if (response.status !== 429 || response.body?.error === 'daily_quota_exceeded') break;
            await this.sleep(delay);
            response = await once();
        }
        if (response.status < 200 || response.status >= 300) {
            const code = typeof response.body?.error === 'string' ? ` (${response.body.error})` : '';
            const detail = abdmErrorDetail(response.body);
            throw new Error(`ABDM request rejected (HTTP ${response.status}${code}).${detail ? ` ${detail}` : ''}`);
        }
        return response.body;
    }

    /** Lightweight check for the Settings test button: one relayed read, no patient data. */
    async testConnectivity(): Promise<{ ok: boolean; mode: 'mock' | 'relay'; detail: string; latencyMs?: number }> {
        const status = this.status();
        if (status.mode === 'mock') {
            return {
                ok: true,
                mode: 'mock',
                detail: status.forced_mock
                    ? 'Mock gateway is on for testing; turn it off to use the relay.'
                    : 'Mock gateway active: pair this computer with NalamDesk Cloud to reach ABDM.'
            };
        }
        const started = this.nowMs();
        try {
            await this.send('abha', 'GET', PROBE_PATH);
            return { ok: true, mode: 'relay', detail: `ABDM reached through the relay as ${status.hfr_id}.`, latencyMs: this.nowMs() - started };
        } catch (error) {
            return { ok: false, mode: 'relay', detail: error instanceof Error ? error.message : 'ABDM relay check failed.' };
        }
    }

    /** RSA-OAEP (SHA-1 MGF1) encryption for Aadhaar/mobile OTP payloads. */
    static encryptWithPublicKey(payload: string, publicKeyPem: string): string {
        return crypto.publicEncrypt(
            {
                key: publicKeyPem,
                padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
                oaepHash: 'sha1'
            },
            Buffer.from(String(payload), 'utf8')
        ).toString('base64');
    }
}

/**
 * ABDM's own words for a refusal, in the shapes the sandbox answers with:
 * `{ error: { code, message } }`, `{ code, message }`, or a map of field
 * names to problems. Bounded, since it is shown to the desk.
 */
export function abdmErrorDetail(body: any): string {
    if (!body || typeof body !== 'object') return '';
    const nested = body.error && typeof body.error === 'object' ? body.error : null;
    const message = String(nested?.message ?? body.message ?? '').trim();
    const code = String(nested?.code ?? body.code ?? '').replace(/[:\s]+$/, '').trim();
    if (message) return `${message}${code ? ` [${code}]` : ''}`.slice(0, 300);
    const fields = Object.entries(body)
        .filter(([key, value]) => key !== 'timestamp' && key !== 'error' && typeof value === 'string')
        .map(([key, value]) => `${key}: ${value}`);
    if (fields.length) return fields.join('; ').slice(0, 300);
    // No message at all: a short snippet of what ABDM sent, so a bare 4xx is
    // not a dead end. Long digit runs and addresses are masked: the body can
    // echo the identifier that was sent.
    const snippet = redactAbdmSnippet(JSON.stringify(body));
    return snippet && snippet !== '{}' ? `ABDM said: ${snippet}` : '';
}

/** Masks what could identify a person in an ABDM error snippet; caps it at 160 characters. */
export function redactAbdmSnippet(text: string): string {
    return String(text || '')
        .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+/g, '<address>')
        .replace(/\d[\d\s-]{4,}\d/g, '<digits>')
        .slice(0, 160);
}

/** The ABDM settings the desk sees: registry identity, the relay connection, and no secrets. */
export function abdmConfigView(settings: any, relay: AbdmRelayService): Record<string, unknown> {
    const s = settings || {};
    const status = relay.status();
    return {
        mock: status.mode === 'mock',
        forced_mock: status.forced_mock,
        paired: status.paired,
        paired_hfr_id: status.hfr_id || '',
        hip_id: s.abdm_hip_id || '',
        counter_id: s.abdm_counter_id || '',
        hfr_id: s.abdm_hfr_id || '',
        hpr_id: s.abdm_hpr_id || '',
        hip_endpoint: s.abdm_hip_endpoint || '',
        has_recipient_key: !!s.abdm_recipient_key
    };
}
