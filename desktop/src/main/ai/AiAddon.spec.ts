import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AiAddon } from './AiAddon';
import { AI_MANIFEST, type AiManifest } from './aiManifest';

const runtimeBytes = Buffer.from('a pretend archive');
const modelBytes = Buffer.from('a pretend model, a little longer');
const sha = (data: Buffer) => crypto.createHash('sha256').update(data).digest('hex');
const file = (name: string, data: Buffer) => ({ name, url: `https://example.test/${name}`, bytes: data.length, sha256: sha(data) });

const manifest: AiManifest = {
    version: 'v1',
    modelName: 'Test model',
    model: file('model.gguf', modelBytes),
    runtimes: { 'linux-x64': file('runtime.tar.gz', runtimeBytes) }
};

describe('AiAddon', () => {
    let dir: string;
    let requests: Array<{ url: string; range?: string }>;
    let served: Record<string, Buffer>;

    const fakeFetch = vi.fn(async (url: any, init?: any) => {
        const range: string | undefined = init?.headers?.Range;
        requests.push({ url: String(url), range });
        const data = served[String(url).split('/').pop()!];
        const from = range ? Number(/bytes=(\d+)-/.exec(range)![1]) : 0;
        return new Response(new Uint8Array(data.subarray(from)), { status: range ? 206 : 200 });
    });
    const extract = async (_archive: string, into: string) => {
        fs.mkdirSync(path.join(into, 'llama-b1'));
        fs.writeFileSync(path.join(into, 'llama-b1', 'llama-server'), '');
    };
    const addon = (platform: NodeJS.Platform = 'linux') => new AiAddon({
        dir: path.join(dir, 'ai'), manifest, platform, arch: 'x64', fetch: fakeFetch as unknown as typeof fetch, extract
    });
    const install = async (target: AiAddon) => {
        const done = vi.fn();
        target.startInstall(done);
        await target.settled();
        return done;
    };

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nalam-ai-'));
        requests = [];
        served = { 'runtime.tar.gz': runtimeBytes, 'model.gguf': modelBytes };
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    it('has nothing until asked, then downloads, checks and unpacks it', async () => {
        const target = addon();
        expect(target.status()).toMatchObject({ supported: true, installed: false, downloading: null });
        expect(requests).toEqual([]);

        const done = await install(target);

        expect(done).toHaveBeenCalledWith(null);
        expect(target.status()).toMatchObject({ installed: true, error: null });
        expect(target.installed()).toEqual({
            server: path.join(dir, 'ai', 'runtime', 'llama-b1', 'llama-server'),
            model: path.join(dir, 'ai', 'model.gguf')
        });
        expect(fs.existsSync(path.join(dir, 'ai', 'runtime.tar.gz'))).toBe(false);
    });

    it('refuses a file that does not match its checksum', async () => {
        served['model.gguf'] = Buffer.from(modelBytes.map((b) => b ^ 1));
        const target = addon();

        const done = await install(target);

        expect(done).toHaveBeenCalledWith(expect.stringContaining('checksum'));
        expect(target.status()).toMatchObject({ installed: false, error: expect.stringContaining('checksum') });
        expect(fs.existsSync(path.join(dir, 'ai', 'model.gguf'))).toBe(false);
        expect(fs.existsSync(path.join(dir, 'ai', 'model.gguf.part'))).toBe(false);
    });

    it('carries on from a download that was cut short', async () => {
        served['model.gguf'] = modelBytes.subarray(0, 10);
        const target = addon();
        await install(target);
        expect(target.status().error).toContain('cut short');

        served['model.gguf'] = modelBytes;
        requests = [];
        await install(target);

        expect(requests).toEqual([{ url: manifest.model.url, range: 'bytes=10-' }]);
        expect(target.status().installed).toBe(true);
    });

    it('can be cancelled without reporting a failure, and removed', async () => {
        const target = addon();
        const done = vi.fn();
        target.startInstall(done);
        await target.cancel();
        expect(done).not.toHaveBeenCalled();
        expect(target.status()).toMatchObject({ installed: false, downloading: null, error: null });

        await install(target);
        await target.remove();
        expect(fs.existsSync(path.join(dir, 'ai'))).toBe(false);
        expect(target.status().installed).toBe(false);
    });

    it('asks for a new download when the pinned version changes', async () => {
        await install(addon());
        const newer = new AiAddon({ dir: path.join(dir, 'ai'), manifest: { ...manifest, version: 'v2' }, platform: 'linux', arch: 'x64' });
        expect(newer.installed()).toBeNull();
    });

    it('is not offered on a computer with no runtime', () => {
        const target = addon('freebsd');
        expect(target.status().supported).toBe(false);
        expect(() => target.startInstall()).toThrow('not available');
    });
});

describe('the pinned add-on', () => {
    it('covers the computers the app is built for, each file pinned by checksum', () => {
        expect(Object.keys(AI_MANIFEST.runtimes)).toEqual(expect.arrayContaining(['win32-x64', 'darwin-arm64', 'linux-x64']));
        for (const pinned of [AI_MANIFEST.model, ...Object.values(AI_MANIFEST.runtimes)]) {
            expect(pinned.url).toMatch(/^https:\/\/(github\.com|huggingface\.co)\//);
            expect(pinned.url).not.toMatch(/\/(latest|main)\//);
            expect(pinned.sha256).toMatch(/^[0-9a-f]{64}$/);
        }
    });
});
