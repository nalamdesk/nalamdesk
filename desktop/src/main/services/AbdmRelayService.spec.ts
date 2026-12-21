import * as crypto from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { CloudUnavailableError, type AbdmRelaySend } from '../cloud/SignedCloudClient';
import { AbdmRelayService, RELAY_MAX_IN_FLIGHT, RELAY_RETRY_DELAYS_MS, abdmConfigView, abdmErrorDetail, redactAbdmSnippet } from './AbdmRelayService';

const HFR = 'IN2710000123';

function relayWith(send: AbdmRelaySend | null, settings: any = {}, nowMs?: () => number) {
    return new AbdmRelayService({ getSettings: () => settings, relay: () => send, pairedHfrId: () => HFR, nowMs });
}

describe('AbdmRelayService', () => {
    it('is the mock until this computer is paired, or while an admin forces it', () => {
        const send = vi.fn() as unknown as AbdmRelaySend;
        expect(relayWith(null).status()).toEqual({ mode: 'mock', paired: false, hfr_id: null, forced_mock: false });
        expect(relayWith(null).isMockMode()).toBe(true);
        expect(relayWith(send).status()).toEqual({ mode: 'relay', paired: true, hfr_id: HFR, forced_mock: false });
        expect(relayWith(send).isMockMode()).toBe(false);
        expect(relayWith(send, { abdm_mock: 1 }).status()).toEqual({ mode: 'mock', paired: true, hfr_id: HFR, forced_mock: true });
        // An explicit "off" only means "follow pairing".
        expect(relayWith(null, { abdm_mock: 0 }).isMockMode()).toBe(true);
        expect(new AbdmRelayService().isMockMode()).toBe(true);
    });

    it('treats unreadable settings or pairing as unpaired and unforced', () => {
        const broken = new AbdmRelayService({
            getSettings: () => { throw new Error('db closed'); },
            relay: () => { throw new Error('restore'); },
            pairedHfrId: () => { throw new Error('nope'); }
        });
        expect(broken.status()).toEqual({ mode: 'mock', paired: false, hfr_id: null, forced_mock: false });
        const send = vi.fn() as unknown as AbdmRelaySend;
        const noHfr = new AbdmRelayService({ relay: () => send, pairedHfrId: () => { throw new Error('nope'); } });
        expect(noHfr.status().hfr_id).toBeNull();
    });

    it('sends through the relay under /abdm/<upstream> and returns the JSON body', async () => {
        const send = vi.fn(async () => ({ status: 200, body: { txnId: 't' } }));
        const relay = relayWith(send);

        expect(await relay.send('abha', 'POST', '/v3/enrollment/enrol/byMobile', { mobile: 'x' })).toEqual({ txnId: 't' });
        expect(send).toHaveBeenCalledWith('POST', '/abdm/abha/v3/enrollment/enrol/byMobile', { mobile: 'x' });

        await relay.send('gateway', 'POST', '/consent/v3/request/init');
        expect(send).toHaveBeenLastCalledWith('POST', '/abdm/gateway/consent/v3/request/init', {});
        await relay.send('gateway', 'POST', '/consent/v3/fetch', { consentId: 'a' }, { 'request-id': 'r-1' });
        expect(send).toHaveBeenLastCalledWith('POST', '/abdm/gateway/consent/v3/fetch', { consentId: 'a' }, { 'request-id': 'r-1' });
        await relay.send('abha', 'GET', '/v3/profile/account', { ignored: true });
        expect(send).toHaveBeenLastCalledWith('GET', '/abdm/abha/v3/profile/account', undefined);
    });

    it('explains refusals, an unreachable relay, and an unpaired computer', async () => {
        await expect(relayWith(null).send('abha', 'GET', '/v3/x')).rejects.toThrow('not paired');
        await expect(relayWith(vi.fn(async () => ({ status: 403, body: { error: 'path_not_allowed' } }))).send('abha', 'GET', '/v3/x'))
            .rejects.toThrow('ABDM request rejected (HTTP 403 (path_not_allowed)).');
        await expect(relayWith(vi.fn(async () => ({ status: 502, body: null }))).send('abha', 'GET', '/v3/x'))
            .rejects.toThrow('ABDM request rejected (HTTP 502).');
        await expect(relayWith(vi.fn(async () => { throw new CloudUnavailableError('network', 'Could not reach NalamDesk Cloud: ECONNRESET'); })).send('abha', 'GET', '/v3/x'))
            .rejects.toThrow('ABDM relay is unreachable: Could not reach NalamDesk Cloud: ECONNRESET');
        await expect(relayWith(vi.fn(async () => { throw new Error('boom'); })).send('abha', 'GET', '/v3/x')).rejects.toThrow('boom');
    });

    it('tests the route to ABDM with one relayed certificate read', async () => {
        let now = 0;
        const send = vi.fn(async () => { now += 120; return { status: 200, body: { publicKey: 'k' } }; });
        expect(await relayWith(send, {}, () => now).testConnectivity()).toEqual({
            ok: true, mode: 'relay', detail: `ABDM reached through the relay as ${HFR}.`, latencyMs: 120
        });
        expect(send).toHaveBeenCalledWith('GET', '/abdm/abha/v3/profile/public/certificate', undefined);

        const failed = await relayWith(vi.fn(async () => ({ status: 401, body: { error: 'device_revoked' } }))).testConnectivity();
        expect(failed).toMatchObject({ ok: false, mode: 'relay', detail: expect.stringContaining('device_revoked') });
        const odd = await relayWith(vi.fn(async () => { throw 'odd'; }) as unknown as AbdmRelaySend).testConnectivity();
        expect(odd).toMatchObject({ ok: false, detail: 'ABDM relay check failed.' });
    });

    it('reports the mock without calling anything', async () => {
        const send = vi.fn() as unknown as AbdmRelaySend;
        expect(await relayWith(null).testConnectivity()).toMatchObject({ ok: true, mode: 'mock', detail: expect.stringContaining('pair this computer') });
        expect(await relayWith(send, { abdm_mock: true }).testConnectivity()).toMatchObject({ ok: true, mode: 'mock', detail: expect.stringContaining('turn it off') });
        expect(send).not.toHaveBeenCalled();
    });

    it('RSA-encrypts OTP payloads for ABHA', () => {
        const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' } });
        const sealed = AbdmRelayService.encryptWithPublicKey('482916', publicKey);
        const opened = crypto.privateDecrypt({ key: privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' }, Buffer.from(sealed, 'base64'));
        expect(opened.toString()).toBe('482916');
    });
});

describe('abdmConfigView', () => {
    it('shows registry identity and the relay connection, and no secrets', () => {
        const send = vi.fn() as unknown as AbdmRelaySend;
        const view = abdmConfigView({
            abdm_hip_id: 'H', abdm_counter_id: 'C', abdm_hfr_id: 'F', abdm_hpr_id: 'P', abdm_hip_endpoint: 'https://x',
            abdm_recipient_key: '{}', abdm_client_id: 'old', abdm_client_secret_protected: 'blob'
        }, relayWith(send));
        expect(view).toEqual({
            mock: false, forced_mock: false, paired: true, paired_hfr_id: HFR,
            hip_id: 'H', counter_id: 'C', hfr_id: 'F', hpr_id: 'P', hip_endpoint: 'https://x', has_recipient_key: true
        });
        expect(abdmConfigView(null, relayWith(null))).toMatchObject({ mock: true, paired: false, paired_hfr_id: '', hip_id: '', has_recipient_key: false });
    });
});

describe('abdmErrorDetail', () => {
    it('prefers the message and code ABDM sends', () => {
        expect(abdmErrorDetail({ error: { code: 'ABDM-1206', message: 'Aadhaar Gateway is unavailable' } }))
            .toBe('Aadhaar Gateway is unavailable [ABDM-1206]');
    });

    it('shows a short masked snippet when ABDM sends no message', () => {
        const detail = abdmErrorDetail({ errors: [{ field: 'abhaAddress', value: '91-1234-5678-9012', hint: 'x.y@abdm' }], status: 400 });
        expect(detail.startsWith('ABDM said: ')).toBe(true);
        expect(detail).toContain('abhaAddress');
        expect(detail).not.toMatch(/1234|5678|9012/);
        expect(detail).not.toContain('x.y@abdm');
    });

    it('says nothing for an empty or missing body', () => {
        expect(abdmErrorDetail({})).toBe('');
        expect(abdmErrorDetail(null)).toBe('');
    });

    it('caps and masks snippets', () => {
        expect(redactAbdmSnippet('{"mobile":"98765 43210","id":"91123456789012"}')).toBe('{"mobile":"<digits>","id":"<digits>"}');
        expect(redactAbdmSnippet('x'.repeat(500))).toHaveLength(160);
    });

    it('carries the snippet into the rejection message', async () => {
        await expect(relayWith(vi.fn(async () => ({ status: 400, body: { errors: [{ field: 'abhaAddress' }] } }))).send('abha', 'POST', '/v3/x', {}))
            .rejects.toThrow('ABDM request rejected (HTTP 400). ABDM said: {"errors":[{"field":"abhaAddress"}]}');
    });
});

describe('AbdmRelayService call queue and 429 retry', () => {
    const ok = { status: 200, body: { ok: true } };

    function relayAt(send: AbdmRelaySend) {
        const sleeps: number[] = [];
        const svc = new AbdmRelayService({
            getSettings: () => ({}), relay: () => send, pairedHfrId: () => HFR,
            sleep: async (ms) => { sleeps.push(ms); }
        });
        return { svc, sleeps };
    }

    it('keeps at most two relay calls in flight and runs the rest in order', async () => {
        let running = 0;
        let peak = 0;
        const order: string[] = [];
        const release: Array<() => void> = [];
        const send = vi.fn((_m: string, path: string) => new Promise<any>((resolve) => {
            running++;
            peak = Math.max(peak, running);
            order.push(path);
            release.push(() => { running--; resolve(ok); });
        })) as unknown as AbdmRelaySend;
        const { svc } = relayAt(send);
        const calls = ['/a', '/b', '/c', '/d', '/e'].map((p) => svc.send('abha', 'GET', p));
        for (let i = 0; i < 5; i++) {
            await vi.waitFor(() => expect(release.length).toBeGreaterThan(i));
            expect(running).toBeLessThanOrEqual(RELAY_MAX_IN_FLIGHT);
            release[i]!();
        }
        await Promise.all(calls);
        expect(peak).toBe(RELAY_MAX_IN_FLIGHT);
        expect(order).toEqual(['/abdm/abha/a', '/abdm/abha/b', '/abdm/abha/c', '/abdm/abha/d', '/abdm/abha/e']);
    });

    it('frees the slot when a call fails', async () => {
        const send = vi.fn()
            .mockRejectedValueOnce(new Error('boom'))
            .mockRejectedValueOnce(new Error('boom'))
            .mockResolvedValue(ok) as unknown as AbdmRelaySend;
        const { svc } = relayAt(send);
        await expect(svc.send('abha', 'GET', '/x')).rejects.toThrow('boom');
        await expect(svc.send('abha', 'GET', '/x')).rejects.toThrow('boom');
        await expect(svc.send('abha', 'GET', '/x')).resolves.toEqual({ ok: true });
    });

    it('tries a 429 again after a pause and succeeds', async () => {
        const send = vi.fn()
            .mockResolvedValueOnce({ status: 429, body: { error: 'rate_limited' } })
            .mockResolvedValueOnce(ok) as unknown as AbdmRelaySend;
        const { svc, sleeps } = relayAt(send);
        await expect(svc.send('abha', 'POST', '/v3/x', { a: 1 })).resolves.toEqual({ ok: true });
        expect(send).toHaveBeenCalledTimes(2);
        expect(sleeps).toEqual([RELAY_RETRY_DELAYS_MS[0]]);
    });

    it('gives up after the last retry with the 429 message', async () => {
        const send = vi.fn().mockResolvedValue({ status: 429, body: null }) as unknown as AbdmRelaySend;
        const { svc, sleeps } = relayAt(send);
        await expect(svc.send('abha', 'GET', '/x')).rejects.toThrow('ABDM request rejected (HTTP 429).');
        expect(send).toHaveBeenCalledTimes(1 + RELAY_RETRY_DELAYS_MS.length);
        expect(sleeps).toEqual(RELAY_RETRY_DELAYS_MS);
    });

    it('does not retry the daily quota or other errors', async () => {
        const quota = vi.fn().mockResolvedValue({ status: 429, body: { error: 'daily_quota_exceeded' } }) as unknown as AbdmRelaySend;
        await expect(relayAt(quota).svc.send('abha', 'GET', '/x')).rejects.toThrow('daily_quota_exceeded');
        expect(quota).toHaveBeenCalledTimes(1);
        const bad = vi.fn().mockResolvedValue({ status: 400, body: {} }) as unknown as AbdmRelaySend;
        await expect(relayAt(bad).svc.send('abha', 'GET', '/x')).rejects.toThrow('HTTP 400');
        expect(bad).toHaveBeenCalledTimes(1);
    });
});
