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
    const handle = await fs.open(next, 'wx', 0o600);
    try {
        await handle.writeFile(Buffer.concat([bytes, digest(bytes)]));
        await handle.sync();
    } finally {
        await handle.close();
    }
    await fs.rename(next, file);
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
