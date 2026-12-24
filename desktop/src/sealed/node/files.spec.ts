import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { FileStore } from './file-store';
import { readWhole, writeSafely } from './files';

let dir: string;

beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sealed-files-')); });
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

describe('the connector\'s files', () => {
    it('are read back whole', async () => {
        await writeSafely(path.join(dir, 'a'), Buffer.from('made up'));
        expect((await readWhole(path.join(dir, 'a')))?.toString()).toBe('made up');
        expect(await fs.readdir(dir)).toEqual(['a']);
    });

    it('leave nothing behind when a write fails', async () => {
        await fs.mkdir(path.join(dir, 'taken', 'full'), { recursive: true });
        await expect(writeSafely(path.join(dir, 'taken'), Buffer.from('made up'))).rejects.toThrow();
        expect(await fs.readdir(dir)).toEqual(['taken']);
    });

    it('are cleared of what a crash left half written', async () => {
        await fs.mkdir(path.join(dir, 'entries'));
        for (const name of ['snapshot.0a1b2c3d.tmp', 'entries/4.0a1b2c3d.tmp']) await fs.writeFile(path.join(dir, name), 'half');
        await new FileStore(dir).load();
        expect(await fs.readdir(dir)).toEqual(['entries']);
        expect(await fs.readdir(path.join(dir, 'entries'))).toEqual([]);
    });
});
