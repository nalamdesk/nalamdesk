/** The clinic computer's own folder for records from other hospitals. Nothing else writes there. */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { OutsideFolder } from '../cloud/outside-records';
import { clearUnfinished, readWhole, writeSafely } from './files';

export const outsideFolder = (dir: string): OutsideFolder => ({
    read: (name) => readWhole(path.join(dir, name)),
    write: async (name, contents) => {
        await writeSafely(path.join(dir, name), contents);
        return true;
    },
    remove: (name) => fs.rm(path.join(dir, name), { force: true }),
    olderThan: async (ms) => {
        await clearUnfinished(dir);
        const names = await fs.readdir(dir).catch((error: any) => {
            if (error?.code === 'ENOENT') return [] as string[];
            throw error;
        });
        const old: string[] = [];
        for (const name of names) {
            const written = await fs.stat(path.join(dir, name)).catch(() => null);
            if (written && Date.now() - written.mtimeMs > ms) old.push(name);
        }
        return old;
    }
});
