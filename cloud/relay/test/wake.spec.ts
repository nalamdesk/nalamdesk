import { createLocalJWKSet, exportJWK, generateKeyPair, jwtVerify } from 'jose';
import { describe, expect, it, vi } from 'vitest';
import type { WakePhone } from '../src/ports.js';
import { createWaker, DynamoWakeLedger, ParameterStoreWakeKey, phoneId, readEndpoint } from '../src/wake.js';
import { harness, HIP_ID } from './helpers.js';

const ANDROID = 'https://fcm.googleapis.com/fcm/send/abc:def';
const IPHONE = 'https://web.push.apple.com/QHabc';

function memoryLedger() {
    const phones = new Map<string, WakePhone>();
    const state = { openAt: 0 };
    return {
        phones: vi.fn(async () => ({ phones: [...phones.values()], openAt: state.openAt })),
        add: vi.fn(async (_device: string, phone: WakePhone) => { phones.set(phone.id, phone); return true; }),
        remove: vi.fn(async (_device: string, id: string) => { phones.delete(id); }),
        pageOpen: vi.fn(async () => undefined),
        kept: phones, state
    };
}

async function made(respond: (url: string) => Response = () => new Response(null, { status: 201 })) {
    const pair = await generateKeyPair('ES256', { extractable: true });
    const ledger = memoryLedger();
    const sent: { url: string; init: RequestInit }[] = [];
    const now = { ms: Date.now() };
    const waker = createWaker({
        key: { load: async () => ({ privateKey: pair.privateKey, publicKey: 'the-public-key' }) }, ledger, contact: 'https://bridge.example', nowMs: () => now.ms,
        fetchFn: (async (url: string, init: RequestInit) => { sent.push({ url, init }); return respond(url); }) as typeof fetch
    });
    const register = (endpoint: string) => ledger.add('dev', { id: phoneId(endpoint), endpoint });
    return { pair, ledger, sent, waker, register, now };
}

describe('Waking phones', () => {
    it('sends an empty push, signed for that push service, that says nothing of whose it is', async () => {
        const { pair, sent, waker, register } = await made();
        await register(ANDROID);
        await waker.wake('dev');
        expect(sent).toHaveLength(1);
        expect(sent[0]!.url).toBe(ANDROID);
        expect(sent[0]!.init.body).toBeUndefined();
        const headers = sent[0]!.init.headers as Record<string, string>;
        expect(headers).toMatchObject({ urgency: 'high', topic: 'mail', ttl: '120' });
        const [, token, key] = /^vapid t=(\S+), k=(\S+)$/.exec(headers.authorization!)!;
        expect(key).toBe('the-public-key');
        const keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(pair.publicKey)), alg: 'ES256' }] });
        const { payload } = await jwtVerify(token!, keys, { audience: 'https://fcm.googleapis.com' });
        expect(payload.sub).toBe('https://bridge.example');
        expect(payload.exp! - Date.now() / 1000).toBeLessThan(24 * 60 * 60);
    });

    it('leaves an iPhone alone while a page is open, and wakes it once none is', async () => {
        const { ledger, sent, waker, register, now } = await made();
        await register(ANDROID);
        await register(IPHONE);
        ledger.state.openAt = now.ms - 30_000;
        await waker.wake('dev');
        expect(sent.map(({ url }) => url)).toEqual([ANDROID]);
        now.ms += 60_000;
        await waker.wake('dev');
        expect(sent.slice(1).map(({ url }) => url).sort()).toEqual([ANDROID, IPHONE]);
    });

    it('forgets a phone whose browser gave its address up, and keeps one that was only refused', async () => {
        const { ledger, waker, register } = await made((url) => new Response(null, { status: url === ANDROID ? 410 : 429 }));
        await register(ANDROID);
        await register(IPHONE);
        await expect(waker.wake('dev')).rejects.toThrow('push_refused_429');
        expect([...ledger.kept.values()].map(({ endpoint }) => endpoint)).toEqual([IPHONE]);
    });

    it('calls push services and nothing else', () => {
        for (const good of [ANDROID, IPHONE, 'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://wns2-pn1p.notify.windows.com/w/?token=x']) {
            expect(readEndpoint(good)).toBe(good);
        }
        for (const bad of ['http://fcm.googleapis.com/x', 'https://fcm.googleapis.com.evil.example/x', 'https://fcm.googleapis.com:8443/x', 'https://a@fcm.googleapis.com/x',
            'https://169.254.169.254/latest', 'https://notify.windows.com/x', 'https://evilpush.apple.com/x', 'nonsense', 7, `${ANDROID}${'x'.repeat(1100)}`]) {
            expect(readEndpoint(bad)).toBeNull();
        }
    });
});

describe('The key that pushes are signed with', () => {
    const failed = (name: string) => Object.assign(new Error(name), { name });

    it('is made once, and is the one that was kept when two make it at the same time', async () => {
        let kept: string | null = null;
        const client = (blind: boolean) => {
            let looked = false;
            return {
                send: vi.fn(async (command: any) => {
                    if (command.constructor.name === 'PutParameterCommand') {
                        if (kept) throw failed('ParameterAlreadyExists');
                        expect(command.input).toMatchObject({ Type: 'SecureString', Overwrite: false });
                        kept = command.input.Value;
                        return {};
                    }
                    if (!kept || (blind && !looked)) {
                        looked = true;
                        throw failed('ParameterNotFound');
                    }
                    return { Parameter: { Value: kept } };
                })
            } as any;
        };
        const first = await new ParameterStoreWakeKey('/wake', client(false)).load();
        const second = await new ParameterStoreWakeKey('/wake', client(true)).load();
        expect(second.publicKey).toBe(first.publicKey);
        // As a browser takes it: an uncompressed point.
        expect(Buffer.from(first.publicKey, 'base64url')).toHaveLength(65);
        expect(Buffer.from(first.publicKey, 'base64url')[0]).toBe(4);
    });

    it('is read again after the store could not be reached', async () => {
        const send = vi.fn().mockRejectedValueOnce(new Error('down')).mockRejectedValueOnce(failed('ParameterNotFound')).mockResolvedValueOnce({});
        const key = new ParameterStoreWakeKey('/wake', { send } as any);
        await expect(key.load()).rejects.toThrow('down');
        expect((await key.load()).publicKey).toBeTruthy();
    });
});

describe('The addresses for phones', () => {
    const relay = async () => {
        const { ledger, sent, waker } = await made();
        const h = await harness({ wake: { ledger, waker }, webOrigins: ['https://app.example'] });
        const post = (path: string, body: unknown) => h.app.request(path, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
        return { h, ledger, sent, post };
    };

    it('give the key, take a phone and let it stop', async () => {
        const { h, ledger, post } = await relay();
        expect(await (await h.app.request('/device/wake')).json()).toEqual({ key: 'the-public-key' });
        expect((await post('/device/wake', { endpoint: ANDROID })).status).toBe(204);
        expect(ledger.add).toHaveBeenCalledWith('dev-1', { id: phoneId(ANDROID), endpoint: ANDROID });
        expect((await post('/device/wake/stop', { endpoint: ANDROID })).status).toBe(204);
        expect(ledger.kept.size).toBe(0);
        expect(JSON.stringify(h.logs)).not.toContain('fcm');
    });

    it('refuse an unsigned call, another address and one phone too many', async () => {
        const { h, ledger, post } = await relay();
        expect((await post('/device/wake', { endpoint: 'https://example.com/x' })).status).toBe(400);
        expect((await post('/device/wake', null)).status).toBe(400);
        ledger.add.mockResolvedValueOnce(false);
        expect((await post('/device/wake', { endpoint: ANDROID })).status).toBe(409);
        h.setAuth({ ok: false, status: 401, code: 'bad_signature' } as any);
        expect((await h.app.request('/device/wake')).status).toBe(401);
        expect((await post('/device/wake', { endpoint: ANDROID })).status).toBe(401);
    });

    it('may be called from the hosted app', async () => {
        const { h } = await relay();
        const asked = await h.app.request('/device/wake', {
            method: 'OPTIONS', headers: { origin: 'https://app.example', 'access-control-request-method': 'POST', 'access-control-request-headers': 'x-nd-signature' }
        });
        expect(asked.headers.get('access-control-allow-origin')).toBe('https://app.example');
    });
});

describe('A callback', () => {
    const callback = async (wake: (device: string) => Promise<void>) => {
        const ledger = memoryLedger();
        const h = await harness({ wake: { ledger, waker: { publicKey: async () => 'k', wake } } });
        h.setFacility({ deviceId: 'dev-9', clinicId: 'clinic-1', hipId: HIP_ID, sealingPublicKey: h.clinic.publicRaw, linkedToBridge: true });
        const response = await h.app.request('/api/v3/hip/patient/care-context/discover', {
            method: 'POST', body: '{}', headers: { authorization: `Bearer ${await h.sign()}`, 'x-hip-id': HIP_ID, 'content-type': 'application/json' }
        });
        return { h, response };
    };

    it('wakes the phones of the pairing it is for', async () => {
        const wake = vi.fn(async () => undefined);
        const { response } = await callback(wake);
        expect(response.status).toBe(202);
        expect(wake).toHaveBeenCalledWith('dev-9');
    });

    it('is taken all the same when the phones cannot be woken, without saying where they are', async () => {
        const { h, response } = await callback(async () => { throw new Error(`request to ${ANDROID} failed`); });
        expect(response.status).toBe(202);
        expect(h.mailbox).toHaveLength(1);
        expect(h.logs).toContainEqual(expect.objectContaining({ path: '/device/wake', code: 'push_failed' }));
        expect(JSON.stringify(h.logs)).not.toContain('fcm');
    });
});

describe('The phones on a pairing', () => {
    it('are added to a row that exists, up to a limit, and page visits are noted only where there are some', async () => {
        const failed = () => Object.assign(new Error('no'), { name: 'ConditionalCheckFailedException' });
        const inputs: any[] = [];
        let refuse = false;
        const send = vi.fn(async (command: any) => {
            inputs.push(command.input);
            if (refuse) throw failed();
            return {};
        });
        let now = 1_000_000;
        const ledger = new DynamoWakeLedger('devices', { send } as any, () => now);
        expect(await ledger.add('dev', { id: 'one', endpoint: ANDROID })).toBe(true);
        expect(inputs[0].ConditionExpression).toBe('attribute_exists(deviceId)');
        expect(inputs[1].ConditionExpression).toContain('size(wakePhones) < :most');

        refuse = true;
        await ledger.pageOpen('dev');
        await ledger.pageOpen('dev');
        expect(inputs).toHaveLength(3);
        expect(inputs[2].ConditionExpression).toBe('attribute_exists(wakePhones)');
        now += 31_000;
        await ledger.pageOpen('dev');
        expect(inputs).toHaveLength(4);
        await ledger.remove('dev', 'one');
        expect((await ledger.phones('dev').catch(() => 'down'))).toBe('down');
    });
});
