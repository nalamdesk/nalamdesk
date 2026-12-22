import * as crypto from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { SignedCloudClient } from '../cloud/SignedCloudClient';
import { AbdmAbhaService } from './AbdmAbhaService';
import { AbdmRelayService } from './AbdmRelayService';

// The real desktop chain (ABHA service, relay service, signed client) against
// a fake that behaves as the sandbox did on the card routes: the relay
// forwards Accept, and ABDM answers 406 unless an image is acceptable.

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const { publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const CERTIFICATE = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function acceptsImage(accept: string): boolean {
    return accept.split(',').some((part) => /^\s*(\*\/\*|image\/(\*|png))/.test(part));
}

function chain() {
    const seen: string[] = [];
    const fetchFn = vi.fn(async (url: string, init: { headers: Record<string, string> }) => {
        const path = new URL(url).pathname.replace(/^\/abdm\/abha/, '');
        seen.push(path);
        if (path === '/v3/profile/public/certificate') return json({ publicKey: CERTIFICATE });
        if (path.endsWith('/request/otp')) return json({ txnId: 'txn-1' });
        if (path === '/v3/phr/web/login/abha/verify') {
            return json({ authResult: 'success', token: 'patient-token', expiresIn: 1800, users: [{ abhaAddress: 'test@sbx', fullName: 'Test One' }] });
        }
        if (path === '/v3/profile/login/verify') {
            return json({ authResult: 'success', token: 'patient-token', expiresIn: 1800, accounts: [{ preferredAbhaAddress: 'test@sbx', ABHANumber: '91-0000-0000-0000', name: 'Test One' }] });
        }
        if (path === '/v3/phr/web/login/profile/abha/phr-card' || path === '/v3/profile/account/abha-card') {
            if (!acceptsImage(init.headers['accept'] || '')) {
                return json({ code: 'ABDM-9999', message: '406 NOT_ACCEPTABLE "Could not find acceptable representation"' }, 400);
            }
            return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } });
        }
        return json({ error: 'unexpected_path' }, 404);
    });
    const { privateKey } = crypto.generateKeyPairSync('ed25519');
    const cloud = new SignedCloudClient({
        baseUrl: () => 'https://relay.test',
        identity: () => ({ deviceId: 'dev_1', hipId: 'IN3310000001', privateKey }),
        fetchFn: fetchFn as unknown as typeof fetch
    });
    const relay = new AbdmRelayService({
        relay: () => (method, path, body, headers) => cloud.signed('relay', method, path, body, { headers }),
        pairedHfrId: () => 'IN3310000001'
    });
    return { abha: new AbdmAbhaService({ relay }), seen };
}

describe('ABHA card after a login, through the whole desktop chain', () => {
    it.each([
        ['ABHA address (PHR login)', 'test@sbx', '/v3/phr/web/login/profile/abha/phr-card'],
        ['ABHA number (profile login)', '91-0000-0000-0000', '/v3/profile/account/abha-card']
    ])('returns the card image for an %s', async (_name, id, cardPath) => {
        const { abha, seen } = chain();
        const { txnId } = await abha.requestLoginOtp(id);
        const verified = await abha.verifyLoginOtp(txnId, '123456');
        const card = await abha.getCard(verified.abhaAddress);
        expect(card).toMatchObject({ mock: false, mimeType: 'image/png', imageBase64: PNG.toString('base64') });
        expect(seen.at(-1)).toBe(cardPath);
    });
});
