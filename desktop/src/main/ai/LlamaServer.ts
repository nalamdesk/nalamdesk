/**
 * Runs the add-on's `llama-server` while summaries are being written. It
 * listens on this computer only, behind a key made for that run, and is
 * stopped after a few idle minutes to give its memory back.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AiInstall } from './AiAddon';
import type { SummaryMessage } from './visitSummary';

const IDLE_MS = 5 * 60_000;
const START_TIMEOUT_MS = 60_000;
const ANSWER_TIMEOUT_MS = 60_000;
const STOP_TIMEOUT_MS = 5000;

export interface LlamaServerOptions {
    spawn?: typeof spawn;
    fetch?: typeof fetch;
    freePort?: () => Promise<number>;
    idleMs?: number;
}

export function freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const { port } = server.address() as net.AddressInfo;
            server.close(() => resolve(port));
        });
    });
}

/**
 * The child's environment: without `LLAMA_*`, which would override the flags
 * below, or the library path an AppImage sets for the app itself.
 */
export function childEnv(env: NodeJS.ProcessEnv, key: string): NodeJS.ProcessEnv {
    const clean = Object.fromEntries(Object.entries(env)
        .filter(([name]) => !name.startsWith('LLAMA_') && name !== 'LD_LIBRARY_PATH'));
    // In the environment, not the arguments, which other users can list.
    return { ...clean, LLAMA_API_KEY: key };
}

export function serverArgs(model: string, port: number, cpus: number): string[] {
    return [
        '--model', model,
        '--host', '127.0.0.1',
        '--port', String(port),
        '--ctx-size', '2048',
        '--parallel', '1',
        // Leave a core for the app and the doctor's other work.
        '--threads', String(Math.max(1, Math.min(4, cpus - 1))),
        // About 400 MB less memory at much the same speed.
        '--no-repack',
        '--cache-ram', '0',
        '--reasoning', 'off',
        '--no-webui',
        '--no-slots',
        '--offline',
        '--log-disable',
        // Gives the memory back even if the app dies without stopping it.
        '--sleep-idle-seconds', '600'
    ];
}

export class LlamaServer {
    private child: ChildProcess | null = null;
    private ready: Promise<{ base: string; key: string }> | null = null;
    private idle: NodeJS.Timeout | null = null;
    private active = 0;

    constructor(private readonly options: LlamaServerOptions = {}) { }

    async complete(install: AiInstall, messages: SummaryMessage[]): Promise<string> {
        this.active++;
        if (this.idle) clearTimeout(this.idle);
        try {
            const { base, key } = await this.start(install);
            const response = await (this.options.fetch ?? fetch)(`${base}/v1/chat/completions`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
                body: JSON.stringify({ messages, temperature: 0, max_tokens: 120 }),
                signal: AbortSignal.timeout(ANSWER_TIMEOUT_MS)
            });
            if (!response.ok) throw new Error(`The AI model did not answer (HTTP ${response.status}).`);
            const body = await response.json() as { choices?: Array<{ message?: { content?: string } }> };
            return String(body.choices?.[0]?.message?.content ?? '');
        } finally {
            if (--this.active === 0 && this.child) {
                this.idle = setTimeout(() => void this.stop(), this.options.idleMs ?? IDLE_MS);
                this.idle.unref?.();
            }
        }
    }

    /** Resolves once the program has gone, so that its files can be deleted (Windows holds them). */
    stop(): Promise<void> {
        if (this.idle) clearTimeout(this.idle);
        this.idle = null;
        const child = this.child;
        this.child = null;
        this.ready = null;
        if (!child) return Promise.resolve();
        return new Promise((resolve) => {
            const giveUp = setTimeout(resolve, STOP_TIMEOUT_MS);
            giveUp.unref?.();
            child.once('exit', () => {
                clearTimeout(giveUp);
                resolve();
            });
            child.kill();
        });
    }

    private start(install: AiInstall): Promise<{ base: string; key: string }> {
        this.ready ??= this.launch(install).catch((error) => {
            void this.stop();
            throw error;
        });
        return this.ready;
    }

    private async launch(install: AiInstall): Promise<{ base: string; key: string }> {
        const port = await (this.options.freePort ?? freePort)();
        const key = crypto.randomBytes(32).toString('hex');
        const child = (this.options.spawn ?? spawn)(install.server, serverArgs(install.model, port, os.cpus().length), {
            cwd: path.dirname(install.server),
            env: childEnv(process.env, key),
            stdio: 'ignore',
            windowsHide: true
        });
        this.child = child;
        let failure: string | null = null;
        const ended = (reason: string) => {
            failure = reason;
            if (this.child === child) {
                this.child = null;
                this.ready = null;
            }
        };
        child.once('error', (error) => ended(error.message));
        child.once('exit', (code, signal) => ended(`it exited with ${signal ?? code}`));

        const base = `http://127.0.0.1:${port}`;
        const deadline = Date.now() + START_TIMEOUT_MS;
        while (Date.now() < deadline) {
            if (failure !== null) throw new Error(`The AI model could not start: ${failure}.`);
            try {
                const health = await (this.options.fetch ?? fetch)(`${base}/health`, { signal: AbortSignal.timeout(2000) });
                if (health.ok && failure === null) return { base, key };
            } catch { /* not listening yet */ }
            await new Promise((resolve) => setTimeout(resolve, 150));
        }
        throw new Error('The AI model took too long to start.');
    }
}
