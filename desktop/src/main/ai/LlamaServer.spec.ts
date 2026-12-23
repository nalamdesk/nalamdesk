import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { LlamaServer, childEnv, serverArgs } from './LlamaServer';

const install = { server: '/ai/runtime/llama-server', model: '/ai/model.gguf' };

function harness(options: { idleMs?: number; exits?: boolean } = {}) {
    const child = Object.assign(new EventEmitter(), { kill: vi.fn() });
    const spawn = vi.fn(() => {
        if (options.exits) queueMicrotask(() => child.emit('exit', 1, null));
        return child;
    });
    const fetch = vi.fn(async (url: any) => {
        if (String(url).endsWith('/health')) {
            if (options.exits) throw new Error('refused');
            return new Response('{}');
        }
        return new Response(JSON.stringify({ choices: [{ message: { content: 'a line' } }] }));
    });
    const server = new LlamaServer({ spawn: spawn as any, fetch: fetch as any, freePort: async () => 4321, idleMs: options.idleMs });
    return { server, child, spawn, fetch };
}

describe('LlamaServer', () => {
    it('listens on this computer only, behind a key that is not on the command line', async () => {
        const { server, spawn, fetch } = harness();

        expect(await server.complete(install, [{ role: 'user', content: 'notes' }])).toBe('a line');
        await server.complete(install, [{ role: 'user', content: 'more' }]);

        expect(spawn).toHaveBeenCalledOnce();
        const [command, args, spawnOptions] = spawn.mock.calls[0] as any;
        expect(command).toBe(install.server);
        expect(args.join(' ')).toContain('--host 127.0.0.1 --port 4321');
        expect(args).toContain('--offline');
        const key = spawnOptions.env.LLAMA_API_KEY;
        expect(key).toMatch(/^[0-9a-f]{64}$/);
        expect(args.join(' ')).not.toContain(key);
        const [url, init] = fetch.mock.calls[1] as any;
        expect(url).toBe('http://127.0.0.1:4321/v1/chat/completions');
        expect(init.headers.Authorization).toBe(`Bearer ${key}`);
        server.stop();
    });

    it('stops after sitting idle, and starts again when next needed', async () => {
        vi.useFakeTimers();
        try {
            const { server, child, spawn } = harness({ idleMs: 1000 });
            await server.complete(install, []);
            vi.advanceTimersByTime(1001);
            expect(child.kill).toHaveBeenCalledOnce();
            await server.complete(install, []);
            expect(spawn).toHaveBeenCalledTimes(2);
            server.stop();
        } finally {
            vi.useRealTimers();
        }
    });

    it('waits for the program to go before saying it has stopped', async () => {
        const { server, child } = harness();
        await server.complete(install, []);
        let stopped = false;
        const stopping = server.stop().then(() => { stopped = true; });
        await Promise.resolve();
        expect(stopped).toBe(false);
        child.emit('exit', null, 'SIGTERM');
        await stopping;
        expect(stopped).toBe(true);
    });

    it('says so when the model cannot start', async () => {
        const { server } = harness({ exits: true });
        await expect(server.complete(install, [])).rejects.toThrow('could not start');
    });

    it('ignores settings left in the environment and leaves a core free', () => {
        const env = childEnv({ PATH: '/bin', LLAMA_ARG_HOST: '0.0.0.0', LD_LIBRARY_PATH: '/tmp/app' }, 'k');
        expect(env).toEqual({ PATH: '/bin', LLAMA_API_KEY: 'k' });
        const threads = (cpus: number) => serverArgs('m', 1, cpus)[serverArgs('m', 1, cpus).indexOf('--threads') + 1];
        expect([threads(1), threads(2), threads(4), threads(16)]).toEqual(['1', '1', '3', '4']);
    });
});
