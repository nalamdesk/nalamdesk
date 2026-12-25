/**
 * What the connector keeps on disk. A file is written beside its old self and
 * moved into place, and carries its own SHA-256, so one cut short by a crash
 * or a full disk is seen for what it is and fetched again.
 */
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

const DIGEST = 32;
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest();

export async function writeSafely(file: string, bytes: Uint8Array): Promise<void> {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const next = `${file}.${randomBytes(4).toString('hex')}.tmp`;
    try {
        const handle = await fs.open(next, 'wx', 0o600);
        try {
            await handle.writeFile(Buffer.concat([bytes, digest(bytes)]));
            await handle.sync();
        } finally {
            await handle.close();
        }
        await fs.rename(next, file);
    } catch (error) {
        await fs.rm(next, { force: true }).catch(() => undefined);
        throw error;
    }
    await syncDirectory(path.dirname(file));
}

/** So the rename itself survives a power cut. Windows cannot open a directory for this. */
async function syncDirectory(dir: string): Promise<void> {
    const handle = await fs.open(dir, 'r').catch(() => null);
    if (!handle) return;
    await handle.sync().catch(() => undefined);
    await handle.close().catch(() => undefined);
}

/** Removes the half-written files a crash left in `dir`. */
export async function clearUnfinished(dir: string): Promise<void> {
    const names = await fs.readdir(dir).catch((error: any) => {
        if (error?.code === 'ENOENT') return [] as string[];
        throw error;
    });
    for (const name of names) {
        if (name.endsWith('.tmp')) await fs.rm(path.join(dir, name), { force: true });
    }
}

/** Null when there is no such file, or it is not all there. */
export async function readWhole(file: string): Promise<Buffer | null> {
    let held: Buffer;
    try {
        held = await fs.readFile(file);
    } catch (error: any) {
        if (error?.code === 'ENOENT') return null;
        throw error;
    }
    if (held.length < DIGEST) return null;
    const bytes = held.subarray(0, held.length - DIGEST);
    return digest(bytes).equals(held.subarray(held.length - DIGEST)) ? bytes : null;
}
