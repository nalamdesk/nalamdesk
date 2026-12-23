import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as crypto from 'node:crypto';
import * as os from 'node:os';
import type { AddressInfo } from 'node:net';
import { DatabaseService } from '../main/services/DatabaseService';
import { TestDatabase } from '../main/testing/TestDatabase';
import { createDeviceKey, deviceKeyFromScalar, deviceKeyScalar, devicePublicKey, devicePublicKeyHash } from '../shared/device-key';
import { formatJoinLink, parseJoinLink } from '../shared/join-link';
import { ApiServer } from './app';
import { markRelayConnection } from './client-origin';
import { issueJoinLink } from './network';
import { generateSelfSignedCertificate } from './tls';

delete process.env['JWT_SECRET'];

const HOST = 'k7q2m4xr5tb3n6dhw5c6p2yzva.relay.example';
const keyHash = (privateKey: string) => devicePublicKeyHash(devicePublicKey(privateKey))!;

describe('join links', () => {
    it('round-trip, and refuse anything else', () => {
        const link = { host: `${HOST}:8443`, serverKey: 'a'.repeat(43), oneTimeKey: 'B_-'.padEnd(43, 'c') };
        expect(parseJoinLink(`  ${formatJoinLink(link)}\n`)).toEqual(link);
        for (const junk of [
            '', 'ABCDE-FGHJK-MNPQR-STVWX', formatJoinLink(link).replace('/1/', '/2/'), `${formatJoinLink(link)}/more`,
            formatJoinLink({ ...link, host: 'localhost' }), formatJoinLink({ ...link, host: 'a.example/evil' }),
            formatJoinLink({ ...link, serverKey: 'short' }), formatJoinLink({ ...link, oneTimeKey: `${'d'.repeat(42)}+` })
        ]) {
            expect(parseJoinLink(junk), junk).toBeNull();
        }
    });

    it('carry a private key as its scalar', () => {
        for (let i = 0; i < 20; i++) {
            const key = createDeviceKey();
            expect(deviceKeyScalar(key)).toMatch(/^[\w-]{43}$/);
            expect(devicePublicKey(deviceKeyFromScalar(deviceKeyScalar(key)))).toBe(devicePublicKey(key));
        }
    });
});

describe('joining through the relay', () => {
    let database: TestDatabase;
    let server: ApiServer;
    let url: string;
    let now: number;
    /** How the next connections arrive: null for the clinic network. */
    let relayKey: string | null | undefined;
    const certificate = generateSelfSignedCertificate({ hostnames: ['nalamdesk-relay'] }).cert;

    beforeEach(async () => {
        database = new TestDatabase();
        const service = new DatabaseService();
        service.setDb(database);
        await service.migrate({ skipBackup: true });
        now = Date.UTC(2026, 11, 1);
        relayKey = undefined;
        server = new ApiServer(service, os.tmpdir(), undefined, undefined, { requireDevice: true, now: () => now });
        await server.start(0, '127.0.0.1');
        const http = (server as any).fastify.server;
        http.prependListener('connection', (socket: object) => {
            if (relayKey !== undefined) markRelayConnection(socket, '203.0.113.7', relayKey);
        });
        url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
        await server.close();
        database.close();
    });

    async function join(body: unknown, viaKey: string | null | undefined): Promise<{ status: number; body: any }> {
        relayKey = viaKey;
        const res = await fetch(`${url}/api/devices/join`, {
            method: 'POST', headers: { 'content-type': 'application/json', connection: 'close' }, body: JSON.stringify(body)
        });
        return { status: res.status, body: await res.json() };
    }

    function newLink() {
        const issued = issueJoinLink(server.authStore!, { host: HOST, certificate }, { createdBy: null, deviceName: 'Dr Rao' });
        const link = parseJoinLink(issued.link)!;
        return { link, oneTime: keyHash(deviceKeyFromScalar(link.oneTimeKey)) };
    }

    const own = () => {
        const key = createDeviceKey();
        return { publicKey: devicePublicKey(key), hash: keyHash(key) };
    };

    it('names the clinic and the whole hash of the key it uses there', () => {
        const { link, oneTime } = newLink();
        const spki = new crypto.X509Certificate(certificate).publicKey.export({ type: 'spki', format: 'der' });
        expect(link.host).toBe(HOST);
        expect(link.serverKey).toBe(crypto.createHash('sha256').update(spki).digest('base64url'));
        expect(server.authStore!.isWaitingJoinKey(oneTime)).toBe(true);
    });

    it('joins the computer that proves the one-time key, which its own key replaces', async () => {
        const { oneTime } = newLink();
        const computer = own();

        const res = await join({ link: true, name: 'ignored', publicKey: computer.publicKey }, oneTime);

        expect(res.status).toBe(200);
        expect(res.body.deviceName).toBe('Dr Rao');
        expect(server.authStore!.getDeviceKey(res.body.deviceId)).toBe(computer.hash);
        expect(server.authStore!.getDevice(res.body.deviceId)!.joinIp).toBe('relay:203.0.113.7');
        expect(server.authStore!.isWaitingJoinKey(oneTime)).toBe(false);
        expect((await join({ link: true, publicKey: own().publicKey }, oneTime)).status).toBe(401);
    });

    it('refuses short codes, however right', async () => {
        const { code } = server.issueJoinCode({ createdBy: null });
        const { oneTime } = newLink();
        expect(await join({ code, name: 'x' }, oneTime)).toEqual({ status: 403, body: { error: 'JOIN_LINK_NEEDED' } });
        for (const key of [null, own().hash]) expect((await join({ code, name: 'x' }, key)).status).toBe(401);
        expect((await join({ code, name: 'x' }, undefined)).status).toBe(200);
    });

    it('needs the one-time key proved, a key of the computer\'s own, and a link still waiting', async () => {
        const { oneTime } = newLink();
        const computer = own();
        const body = { link: true, publicKey: computer.publicKey };

        expect((await join(body, null)).status).toBe(401);
        expect((await join(body, own().hash)).status).toBe(401);
        expect((await join({ link: true }, oneTime)).body).toEqual({ error: 'INVALID_KEY' });
        const { link } = newLink();
        const reused = devicePublicKey(deviceKeyFromScalar(link.oneTimeKey));
        expect((await join({ link: true, publicKey: reused }, keyHash(deviceKeyFromScalar(link.oneTimeKey)))).body)
            .toEqual({ error: 'INVALID_KEY' });
        // A link means nothing on the clinic network.
        expect((await join(body, undefined)).status).toBe(400);

        now += 16 * 60 * 1000;
        expect(server.authStore!.isWaitingJoinKey(oneTime)).toBe(false);
        expect((await join(body, oneTime)).status).toBe(401);
    });
});
