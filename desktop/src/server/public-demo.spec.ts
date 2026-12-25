import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseService } from '../main/services/DatabaseService';
import { TestDatabase } from '../main/testing/TestDatabase';
import { ApiServer } from './app';
import { buildNetworkOptions } from './network';
import { PUBLIC_DEMO_USERNAME } from './public-demo';

delete process.env['JWT_SECRET'];

const PASSWORD = 'correct horse battery staple';

describe('public demo clinic', () => {
    let service: DatabaseService;
    let server: ApiServer;

    beforeEach(async () => {
        service = new DatabaseService();
        service.setDb(new TestDatabase());
        await service.migrate({ skipBackup: true });
        await service.ensureAdminUser(PASSWORD);
        await service.seedPublicDemo({ username: PUBLIC_DEMO_USERNAME, password: PASSWORD });
        server = new ApiServer(service, os.tmpdir(), undefined, undefined,
            buildNetworkOptions({ dataDir: os.tmpdir(), env: { NALAMDESK_DEMO: '1', NALAMDESK_TLS: 'proxy' } }));
    });

    afterEach(async () => {
        await server.close();
    });

    const post = (url: string, payload: unknown, token?: string) => server.inject({
        method: 'POST', url, payload: payload as any,
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }
    });
    const startDemo = async () => (await post('/api/demo/session', {})).json() as { token: string; user: { role: string; name: string } };

    it('is marked as the demo, with made-up patients waiting', async () => {
        expect(service.isPublicDemo()).toBe(true);
        const hello = (await server.inject({ method: 'GET', url: '/api/server/hello' })).json();
        expect(hello).toMatchObject({ demo: true, requireDevice: false });

        const { token, user } = await startDemo();
        expect(user).toMatchObject({ role: 'doctor', name: 'Dr. Priya Raman' });
        const queue = await post('/api/ipc/getQueue', [], token);
        expect(queue.statusCode).toBe(200);
        expect(queue.json()).toHaveLength(7);
    });

    it('lets the CDN keep files named by their content, and nothing else', async () => {
        const web = fs.mkdtempSync(path.join(os.tmpdir(), 'nalamdesk-web-'));
        fs.writeFileSync(path.join(web, 'main-AB12CD34.js'), '1');
        fs.writeFileSync(path.join(web, 'index.html'), '<html></html>');
        const files = new ApiServer(service, web, undefined, undefined, { publicDemo: { username: PUBLIC_DEMO_USERNAME } });
        try {
            const cache = async (url: string) => (await files.inject({ method: 'GET', url })).headers['cache-control'];
            expect(await cache('/main-AB12CD34.js')).toBe('public, max-age=86400, immutable');
            expect(await cache('/index.html')).toBe('public, max-age=0');
        } finally {
            await files.close();
            fs.rmSync(web, { recursive: true, force: true });
        }
    });

    it('takes no passwords and joins no computers', async () => {
        for (const url of ['/api/auth/login', '/api/devices/join']) {
            const res = await post(url, { username: 'admin', password: PASSWORD, code: 'x' });
            expect(res.statusCode, url).not.toBe(200);
            expect(res.json().token, url).toBeUndefined();
        }
    });

    it('keeps the visitor to a doctor, without ABDM or the shared password', async () => {
        const { token } = await startDemo();
        for (const method of ['abdmAbhaRequestOtp', 'abdmTransferBundle', 'updateUserPassword', 'saveSettings', 'getUsers']) {
            expect((await post(`/api/ipc/${method}`, [{}], token)).statusCode, method).toBe(403);
        }
        expect((await server.inject({ method: 'GET', url: '/api/admin/devices', headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(403);
    });

    it('is off unless asked for, and a clinic without the marker is not a demo', async () => {
        expect(buildNetworkOptions({ dataDir: os.tmpdir(), env: { NALAMDESK_TLS: 'proxy' } })).toMatchObject({ requireDevice: true, publicDemo: undefined });
        const clinic = new DatabaseService();
        clinic.setDb(new TestDatabase());
        await clinic.migrate({ skipBackup: true });
        expect(clinic.isPublicDemo()).toBe(false);
    });
});
