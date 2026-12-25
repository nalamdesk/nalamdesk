import * as crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
// The desktop's client against this API, so the two cannot drift apart.
import { BillingService } from '../../../desktop/src/main/cloud/BillingService';
import { setup } from './helpers.js';

function desktop(cloud: ReturnType<typeof setup>, identities: () => any[], clockOffset = 0) {
    return new BillingService({
        baseUrl: () => 'http://127.0.0.1:1', identities, nowMs: () => cloud.clock.now + clockOffset,
        fetchFn: (async (url: string, init: RequestInit) => cloud.app.request(url, init)) as typeof fetch
    });
}
const identity = (clinic: { deviceId: string; privateKey: crypto.KeyObject }) => ({ deviceId: clinic.deviceId, hipId: '', privateKey: clinic.privateKey });

describe('the desktop client against the billing API', () => {
    it('buys a plan for both of a clinic\'s keys and shows it', async () => {
        const cloud = setup();
        const backup = cloud.clinic('backup');
        const device = cloud.clinic('relay');
        const billing = desktop(cloud, () => [identity(backup), identity(device)]);

        expect(await billing.status()).toMatchObject({ available: true, linked: true, plan: null, testMode: true });
        const made = await billing.checkout('starter');
        expect(made).toEqual({ url: 'https://rzp.test/plink_1', amount: 299_900, testMode: true });
        await cloud.pay(made.url);
        expect(await billing.status()).toMatchObject({ plan: 'starter', period: 'year' });
        expect((await cloud.account(backup))!.members).toHaveLength(2);
    });

    it('buys a month when asked to', async () => {
        const cloud = setup();
        const backup = cloud.clinic('backup');
        const billing = desktop(cloud, () => [identity(backup)]);
        const made = await billing.checkout('pro', 'month');
        expect(made.amount).toBe(79_900);
        await cloud.pay(made.url);
        expect(await billing.status()).toMatchObject({ plan: 'pro', period: 'month' });
        await expect(billing.checkout('pro', 'week')).rejects.toThrow('bad_request');
    });

    it('works with a wrong clock', async () => {
        const cloud = setup();
        const backup = cloud.clinic('backup');
        const device = cloud.clinic('relay');
        const billing = desktop(cloud, () => [identity(backup), identity(device)], -3_600_000);
        await cloud.pay((await billing.checkout('starter')).url);
        expect((await cloud.account(backup))!.members).toHaveLength(2);
    });

    it('uses the other key when one is not accepted', async () => {
        const cloud = setup();
        const revoked = cloud.clinic('backup', 'revoked');
        const device = cloud.clinic('relay');
        const billing = desktop(cloud, () => [identity(revoked), null, identity(device)]);
        await cloud.pay((await billing.checkout('pro')).url);
        expect(await billing.status()).toMatchObject({ linked: true, plan: 'pro' });

        const half = desktop(cloud, () => [identity(cloud.clinic('backup')), identity(revoked)]);
        expect((await half.checkout('starter')).amount).toBe(299_900);
    });

    it('says what to do when the cloud does not know the clinic', async () => {
        const cloud = setup();
        const stranger = { deviceId: 'dev_unknown_1', hipId: '', privateKey: crypto.generateKeyPairSync('ed25519').privateKey };
        for (const keys of [[], [stranger]]) {
            const billing = desktop(cloud, () => keys);
            expect(await billing.status()).toEqual({ available: true, linked: false });
            await expect(billing.checkout('starter')).rejects.toThrow('Turn on cloud backup');
        }
        await expect(desktop(cloud, () => []).checkout('gold')).rejects.toThrow('bad_request');
    });

    it('never passes on a payment link that is not https', async () => {
        const answer = (url: string) => new BillingService({
            baseUrl: () => 'http://127.0.0.1:1',
            identities: () => [{ deviceId: 'dev_00000001', hipId: '', privateKey: crypto.generateKeyPairSync('ed25519').privateKey }],
            fetchFn: (async () => new Response(JSON.stringify({ plan: null, url, pending: { url, plan: 'starter', amount: 1 } }))) as typeof fetch
        });
        for (const url of ['file:///etc/passwd', 'http://pay.example.com/x', 'smb://host/share', 'not a link']) {
            expect(await answer(url).status()).toMatchObject({ linked: true, pending: null });
            await expect(answer(url).checkout('starter')).rejects.toThrow('bad_link');
        }
        expect(await answer('https://rzp.io/i/x').status()).toMatchObject({ pending: { url: 'https://rzp.io/i/x' } });
    });

    it('is absent from a build without a billing address', async () => {
        const billing = new BillingService({ baseUrl: () => null, identities: () => [] });
        expect(billing.available()).toBe(false);
        expect(await billing.status()).toEqual({ available: false, linked: false });
    });
});
