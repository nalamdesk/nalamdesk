import * as node from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import * as here from './crypto';
import { Buffer as BrowserBuffer } from './buffer';

const same = (a: Uint8Array, b: Uint8Array) => expect(Buffer.from(a).toString('hex')).toBe(Buffer.from(b).toString('hex'));

/** Each result is taken to Node's own cryptography, which must agree with it. */
describe('node:crypto in the browser', () => {
    it('hashes, with and without a key, as Node does', () => {
        for (const text of ['', 'ருக்மணி', 'x'.repeat(100_000)]) {
            for (const name of ['sha256', 'md5']) {
                expect(here.createHash(name).update(text, 'utf8').digest('hex')).toBe(node.createHash(name).update(text, 'utf8').digest('hex'));
            }
            expect(here.createHmac('sha256', 'key').update(text).digest('base64')).toBe(node.createHmac('sha256', 'key').update(text).digest('base64'));
        }
        same(here.createHash('sha256').update('a').update(Buffer.from('b')).digest(), node.createHash('sha256').update('ab').digest());
        expect(() => here.createHash('sha1')).toThrow('not available');
        const args = ['sha256', node.randomBytes(32), node.randomBytes(20), Buffer.from('label'), 32] as const;
        same(new Uint8Array(here.hkdfSync(...args)), new Uint8Array(node.hkdfSync(...args)));
    });

    it('writes and reads keys in the forms Node does', () => {
        for (const type of ['ed25519', 'x25519'] as const) {
            const { privateKey, publicKey } = here.generateKeyPairSync(type);
            const theirs = node.createPrivateKey(privateKey.export({ type: 'pkcs8', format: 'pem' }));
            expect(theirs.asymmetricKeyType).toBe(type);
            expect(privateKey.export({ type: 'pkcs8', format: 'pem' })).toBe(theirs.export({ type: 'pkcs8', format: 'pem' }));
            same(publicKey.export({ type: 'spki', format: 'der' }), node.createPublicKey(theirs).export({ type: 'spki', format: 'der' }));
            const back = here.createPrivateKey({ key: theirs.export({ type: 'pkcs8', format: 'der' }), format: 'der', type: 'pkcs8' });
            same(back.raw, privateKey.raw);
        }
        expect(() => here.createPublicKey({ key: Buffer.alloc(44), format: 'der', type: 'spki' })).toThrow('Not a public key');
        expect(() => here.generateKeyPairSync('ec')).toThrow('not available');
    });

    it('signs what Node accepts, and refuses the wrong key', () => {
        const { privateKey } = here.generateKeyPairSync('ed25519');
        const data = Buffer.from('nalamdesk-req-v1');
        const theirs = node.createPrivateKey(privateKey.export({ type: 'pkcs8', format: 'pem' }));
        same(here.sign(null, data, privateKey), node.sign(null, data, theirs));
        expect(() => here.sign(null, data, here.generateKeyPairSync('x25519').privateKey)).toThrow('ed25519');
    });

    it('agrees on a secret with Node, and refuses a key that gives none', () => {
        const mine = here.generateKeyPairSync('x25519');
        const theirs = node.generateKeyPairSync('x25519');
        const shared = here.diffieHellman({
            privateKey: mine.privateKey,
            publicKey: here.createPublicKey({ key: theirs.publicKey.export({ type: 'spki', format: 'der' }), format: 'der', type: 'spki' })
        });
        same(shared, node.diffieHellman({
            privateKey: theirs.privateKey, publicKey: node.createPublicKey({ key: mine.publicKey.export({ type: 'spki', format: 'der' }), format: 'der', type: 'spki' })
        }));
        const zero = new here.KeyObject('public', 'x25519', new Uint8Array(32));
        expect(() => here.diffieHellman({ privateKey: mine.privateKey, publicKey: zero })).toThrow();
    });

    it('seals and opens AES-256-GCM with Node, and gives out nothing that was changed', () => {
        const [key, iv, aad, plain] = [node.randomBytes(32), node.randomBytes(12), Buffer.from('clinic|type'), node.randomBytes(100_000)];
        const mine = here.createCipheriv('aes-256-gcm', key, iv);
        mine.setAAD(aad);
        const sealed = Buffer.concat([mine.update(plain), mine.final()]);
        const theirs = node.createCipheriv('aes-256-gcm', key, iv);
        theirs.setAAD(aad);
        same(sealed, Buffer.concat([theirs.update(plain), theirs.final()]));
        same(mine.getAuthTag(), theirs.getAuthTag());

        const open = (data: Uint8Array, bound: Uint8Array) => {
            const decipher = here.createDecipheriv('aes-256-gcm', key, iv);
            decipher.setAAD(bound);
            decipher.setAuthTag(theirs.getAuthTag());
            return Buffer.concat([decipher.update(data), decipher.final()]);
        };
        same(open(sealed, aad), plain);
        const changed = Buffer.from(sealed);
        changed[5] ^= 1;
        expect(() => open(changed, aad)).toThrow();
        expect(() => open(sealed, Buffer.from('other|type'))).toThrow();
        expect(() => here.createDecipheriv('aes-256-gcm', key, iv).setAuthTag(Buffer.alloc(4))).toThrow('tag length');
        expect(() => here.createCipheriv('aes-256-cbc', key, iv)).toThrow('not available');
    });

    it('draws numbers from the whole range, compares, and writes base64url', () => {
        const drawn = new Set(Array.from({ length: 400 }, () => here.randomInt(0, 10)));
        expect([...drawn].sort()).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
        expect(here.timingSafeEqual(Buffer.from('ab'), Buffer.from('ab'))).toBe(true);
        expect(here.timingSafeEqual(Buffer.from('ab'), Buffer.from('ac'))).toBe(false);
        for (let size = 0; size < 40; size++) {
            const bytes = node.randomBytes(size);
            expect(BrowserBuffer.from(bytes).toString('base64url')).toBe(bytes.toString('base64url'));
            same(BrowserBuffer.from(bytes.toString('base64url'), 'base64'), bytes);
        }
    });
});

/** The ABDM and cloud code itself, on each side's cryptography in turn. */
describe('what the shared code makes in the browser', () => {
    const load = async (browser: boolean) => {
        vi.resetModules();
        if (browser) vi.doMock('node:crypto', () => here);
        else vi.doUnmock('node:crypto');
        const [fidelius, signing, identity, mailbox] = await Promise.all([
            import('../../../main/services/FideliusService'), import('../../../main/cloud/requestSigning'),
            import('../../../main/cloud/DeviceIdentity'), import('../../../main/cloud/mailboxSeal')
        ]);
        return { ...fidelius, ...signing, ...identity, ...mailbox };
    };
    type Side = Awaited<ReturnType<typeof load>>;
    const both = async () => {
        const browser = await load(true);
        const server = await load(false);
        return { browser, server };
    };

    it('lets each side read the health records the other encrypted for it', async () => {
        const { browser, server } = await both();
        const record = { resourceType: 'Bundle', name: 'ருக்மணி', note: 'x'.repeat(50_000) };
        const send = (from: Side, to: Side) => {
            const reader = new to.FideliusService();
            const { keyMaterial, privateKeyPem } = reader.generateKeyMaterial();
            const envelope = new from.FideliusService().encryptBundle(record, keyMaterial);
            return JSON.parse(reader.decryptPlaintext(envelope, privateKeyPem, keyMaterial.nonce));
        };
        expect(send(browser, server)).toEqual(record);
        expect(send(server, browser)).toEqual(record);
    });

    it('signs a call exactly as the desktop does', async () => {
        const { browser, server } = await both();
        const pair = browser.newSigningKey();
        const call = {
            deviceId: 'dev_1', audience: 'relay' as const, method: 'POST', path: '/inbox/ack', body: Buffer.from('{"ids":["a"]}'),
            hipId: 'IN2710000123', nowMs: 1_800_000_000_000, nonce: 'n'.repeat(22)
        };
        const theirs = node.createPrivateKey(pair.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string);
        expect(browser.signedHeaders({ ...call, privateKey: pair.privateKey })).toEqual(server.signedHeaders({ ...call, privateKey: theirs }));
        expect(browser.keyFingerprint(pair.publicKey)).toBe(server.keyFingerprint(pair.publicKey));
    });
});
