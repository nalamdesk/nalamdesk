import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as os from 'node:os';
import { DatabaseService } from '../main/services/DatabaseService';
import { TestDatabase } from '../main/testing/TestDatabase';
import { ABDM_NOT_AVAILABLE, abdmInThisBuild, cloudOffered, isAbdmMethod } from '../shared/features';
import { ApiServer } from './app';

delete process.env['JWT_SECRET'];

const PASSWORD = 'correct horse battery staple';

describe('a build without ABDM', () => {
    let service: DatabaseService;
    const servers: ApiServer[] = [];

    beforeEach(async () => {
        service = new DatabaseService();
        service.setDb(new TestDatabase());
        await service.migrate({ skipBackup: true });
        await service.ensureAdminUser(PASSWORD);
    });

    afterEach(async () => {
        await Promise.all(servers.splice(0).map((server) => server.close()));
    });

    async function signedIn(abdm?: boolean) {
        const server = new ApiServer(service, os.tmpdir(), undefined, undefined, { abdm });
        servers.push(server);
        const post = (url: string, payload: unknown, token?: string) => server.inject({
            method: 'POST', url, payload: payload as any,
            headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }
        });
        const login = (await post('/api/auth/login', { username: 'admin', password: PASSWORD })).json();
        return (method: string) => post(`/api/ipc/${method}`, [{}], login.accessToken ?? login.token);
    }

    it('is what build-identity.json says, and keeps ABDM where nothing says', () => {
        expect(abdmInThisBuild({ abdm: false })).toBe(false);
        for (const identity of [null, {}, { abdm: true }]) expect(abdmInThisBuild(identity)).toBe(true);
    });

    it('offers pairing and booking in a release only where it has their addresses', () => {
        const addresses = (...have: string[]) => (audience: string) => have.includes(audience) ? 'https://cloud.example.com' : null;
        const release = { publicRelease: true };
        expect(cloudOffered(release, addresses())).toEqual({ pairing: false, booking: false });
        expect(cloudOffered(release, addresses('booking'))).toEqual({ pairing: false, booking: false });
        expect(cloudOffered(release, addresses('relay'))).toEqual({ pairing: true, booking: false });
        expect(cloudOffered(release, addresses('relay', 'booking'))).toEqual({ pairing: true, booking: true });
        for (const identity of [null, {}, { publicRelease: false }]) {
            expect(cloudOffered(identity, addresses())).toEqual({ pairing: true, booking: true });
        }
    });

    it('covers every ABDM method but the one the screens ask', () => {
        for (const method of ['abdmAbhaRequestOtp', 'abdmHipLinkVisit', 'abdmGetShareTokens', 'findPatientByAbha']) {
            expect(isAbdmMethod(method)).toBe(true);
        }
        for (const method of ['abdmGetConfig', 'getPatients', 'saveSettings']) expect(isAbdmMethod(method)).toBe(false);
    });

    it('refuses ABDM calls and tells the screens there is none', async () => {
        const call = await signedIn(false);
        for (const method of ['abdmAbhaRequestOtp', 'abdmSimulateShare', 'abdmGetShareTokens']) {
            const response = await call(method);
            expect(response.statusCode).toBe(403);
            expect(response.json()).toEqual({ error: ABDM_NOT_AVAILABLE });
        }
        expect((await call('abdmGetConfig')).json()).toMatchObject({ available: false });
    });

    it('leaves ABDM as it is in a developer or test build', async () => {
        const call = await signedIn();
        expect((await call('abdmGetConfig')).json()).toMatchObject({ available: true, mock: true });
        expect((await call('abdmGetShareTokens')).statusCode).toBe(200);
    });
});
