/**
 * Downloads, checks and removes the optional AI add-on. It lives in its own
 * folder in the app's data directory, outside the database and its backups.
 * Only the pinned add-on files are fetched; nothing is sent.
 */

import { execFile } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { AiFile, AiManifest } from './aiManifest';

export interface AiAddonStatus {
    /** False on computers no runtime is published for. */
    supported: boolean;
    installed: boolean;
    modelName: string;
    downloadBytes: number;
    downloading: { received: number; total: number } | null;
    /** Why the last download stopped, until the next one starts. */
    error: string | null;
}

export interface AiAddonOptions {
    dir: string;
    manifest: AiManifest;
    platform?: NodeJS.Platform;
    arch?: string;
    fetch?: typeof fetch;
    extract?: (archive: string, into: string) => Promise<void>;
}

export interface AiInstall {
    server: string;
    model: string;
}

const SERVER_NAMES = ['llama-server', 'llama-server.exe'];

/** `tar` ships with Linux, macOS and Windows 10 onwards, where it also reads zip. */
function extractWithTar(archive: string, into: string): Promise<void> {
    const tar = process.platform === 'win32'
        ? path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'tar.exe')
        : 'tar';
    return new Promise((resolve, reject) => {
        execFile(tar, ['-xf', archive, '-C', into], (error) => error ? reject(error) : resolve());
    });
}

/** The server binary, at the root of the archive or one folder down. */
function findServer(dir: string): string | null {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            const nested = findServer(full);
            if (nested) return nested;
        } else if (SERVER_NAMES.includes(entry.name)) {
            return full;
        }
    }
    return null;
}

export class AiAddon {
    private readonly runtime: AiFile | undefined;
    private controller: AbortController | null = null;
    private running: Promise<void> | null = null;
    private progress: { received: number; total: number } | null = null;
    private error: string | null = null;

    constructor(private readonly options: AiAddonOptions) {
        const key = `${options.platform ?? process.platform}-${options.arch ?? process.arch}`;
        this.runtime = options.manifest.runtimes[key];
    }

    private get marker(): string { return path.join(this.options.dir, 'installed.json'); }
    private get runtimeDir(): string { return path.join(this.options.dir, 'runtime'); }
    private get modelPath(): string { return path.join(this.options.dir, this.options.manifest.model.name); }

    /** The installed files, or null when this version of the add-on is not there. */
    installed(): AiInstall | null {
        try {
            const marker = JSON.parse(fs.readFileSync(this.marker, 'utf8'));
            if (marker.version !== this.options.manifest.version) return null;
            const server = path.join(this.runtimeDir, String(marker.server));
            if (!fs.existsSync(server)) return null;
            if (fs.statSync(this.modelPath).size !== this.options.manifest.model.bytes) return null;
            return { server, model: this.modelPath };
        } catch {
            return null;
        }
    }

    status(): AiAddonStatus {
        return {
            supported: !!this.runtime,
            installed: !this.controller && !!this.installed(),
            modelName: this.options.manifest.modelName,
            downloadBytes: (this.runtime?.bytes ?? 0) + this.options.manifest.model.bytes,
            downloading: this.progress && { ...this.progress },
            error: this.error
        };
    }

    /** Starts the download and returns at once; `status` reports how it goes. */
    startInstall(onDone?: (error: string | null) => void): void {
        if (this.controller || this.installed()) return;
        if (!this.runtime) throw new Error('The AI add-on is not available for this computer.');
        const controller = new AbortController();
        this.controller = controller;
        this.error = null;
        this.progress = { received: 0, total: this.runtime.bytes + this.options.manifest.model.bytes };
        this.running = this.install(this.runtime, controller.signal)
            .then(() => null, (e: unknown) => controller.signal.aborted ? null
                : e instanceof Error ? e.message : 'The download failed.')
            .then((error) => {
                this.error = error;
                this.progress = null;
                this.controller = null;
                if (!controller.signal.aborted) onDone?.(error);
            });
    }

    /** Resolves when the running download has ended, however it ended. */
    async settled(): Promise<void> {
        await this.running;
    }

    /** Stops a download, keeping what has arrived so that it can carry on later. */
    async cancel(): Promise<void> {
        this.controller?.abort();
        await this.settled();
    }

    async remove(): Promise<void> {
        await this.cancel();
        this.error = null;
        fs.rmSync(this.options.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }

    private async install(runtime: AiFile, signal: AbortSignal): Promise<void> {
        const { dir, manifest } = this.options;
        fs.mkdirSync(dir, { recursive: true });
        fs.rmSync(this.marker, { force: true });
        const archive = path.join(dir, runtime.name);
        await this.download(runtime, archive, 0, signal);
        await this.download(manifest.model, this.modelPath, runtime.bytes, signal);

        fs.rmSync(this.runtimeDir, { recursive: true, force: true });
        fs.mkdirSync(this.runtimeDir, { recursive: true });
        await (this.options.extract ?? extractWithTar)(archive, this.runtimeDir);
        const server = findServer(this.runtimeDir);
        if (!server) throw new Error('The downloaded runtime has no server program in it.');
        fs.rmSync(archive, { force: true });
        signal.throwIfAborted();
        fs.writeFileSync(this.marker, JSON.stringify({ version: manifest.version, server: path.relative(this.runtimeDir, server) }));
    }

    /**
     * Fetches one file to `target`, carrying on from a part download. The file
     * takes its final name only after its size and SHA-256 match.
     */
    private async download(file: AiFile, target: string, before: number, signal: AbortSignal): Promise<void> {
        if (fs.existsSync(target) && await sha256(target) === file.sha256) {
            this.progress!.received = before + file.bytes;
            return;
        }
        const part = `${target}.part`;
        let have = fs.existsSync(part) ? fs.statSync(part).size : 0;
        if (have > file.bytes) have = 0;
        if (have < file.bytes) {
            const response = await (this.options.fetch ?? fetch)(file.url, {
                signal,
                headers: have ? { Range: `bytes=${have}-` } : {}
            });
            if (!response.ok || !response.body) throw new Error(`Download failed (HTTP ${response.status}). Try again.`);
            // A server that ignores Range sends the whole file again.
            if (response.status !== 206) have = 0;
            let received = have;
            const count = new Transform({
                transform: (chunk: Buffer, _encoding, callback) => {
                    received += chunk.length;
                    if (received > file.bytes) return callback(new Error('The download is larger than expected.'));
                    this.progress!.received = before + received;
                    callback(null, chunk);
                }
            });
            await pipeline(Readable.fromWeb(response.body as any), count,
                fs.createWriteStream(part, { flags: have ? 'a' : 'w' }), { signal });
        }
        if (fs.statSync(part).size !== file.bytes) throw new Error('The download was cut short. Try again.');
        if (await sha256(part) !== file.sha256) {
            fs.rmSync(part, { force: true });
            throw new Error('The downloaded file did not match its checksum and was deleted. Try again.');
        }
        fs.renameSync(part, target);
        this.progress!.received = before + file.bytes;
    }
}

async function sha256(file: string): Promise<string> {
    const hash = crypto.createHash('sha256');
    await pipeline(fs.createReadStream(file), hash);
    return hash.digest('hex');
}
