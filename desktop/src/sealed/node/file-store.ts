/** A device's sealed copy of the records, kept as files. Like the browser's store, it holds only sealed bytes. */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fromBase64Url, toBase64Url } from '../../shared/sealed/bytes';
import { readHeader } from '../../shared/sealed/envelope';
import { Anchor, DeviceStore, KEPT_BEHIND, Stored } from '../device/local-store';
import { clearUnfinished, readWhole, writeSafely } from './files';

const encoded = (map: object) => Object.fromEntries(Object.entries(map).map(([id, bytes]) => [id, toBase64Url(bytes as Uint8Array)]));
const decoded = (map: Record<string, string>) => Object.fromEntries(Object.entries(map).map(([id, text]) => [id, fromBase64Url(text)]));

export class FileStore implements DeviceStore {
    constructor(private readonly dir: string) { }

    private get snapshotFile() { return path.join(this.dir, 'snapshot'); }
    private get knownFile() { return path.join(this.dir, 'known'); }
    private get entriesDir() { return path.join(this.dir, 'entries'); }

    private async numbers(): Promise<number[]> {
        const names = await fs.readdir(this.entriesDir).catch((error: any) => {
            if (error?.code === 'ENOENT') return [] as string[];
            throw error;
        });
        return names.filter((name) => /^\d+$/.test(name)).map(Number).sort((a, b) => a - b);
    }

    async load(): Promise<Stored> {
        await clearUnfinished(this.dir);
        await clearUnfinished(this.entriesDir);
        const entries: Uint8Array[] = [];
        for (const n of await this.numbers()) {
            const entry = await readWhole(path.join(this.entriesDir, String(n)));
            if (entry) entries.push(entry);
        }
        const known = await readWhole(this.knownFile);
        return { snapshot: await readWhole(this.snapshotFile), entries, known: known ? this.anchor(known) : null };
    }

    private anchor(bytes: Buffer): Anchor {
        const { n, head, current, former, wraps } = JSON.parse(bytes.toString('utf8'));
        return { n, head, current: decoded(current), former: decoded(former), wraps: decoded(wraps) };
    }

    private async keepKnown({ n, head, current, former, wraps }: Anchor) {
        const text = JSON.stringify({ n, head, current: encoded(current), former: encoded(former), wraps: encoded(wraps) });
        await writeSafely(this.knownFile, Buffer.from(text));
    }

    async putSnapshot(envelope: Uint8Array, known: Anchor) {
        await writeSafely(this.snapshotFile, envelope);
        await this.keepKnown(known);
        const { n } = readHeader(envelope);
        for (const number of await this.numbers()) {
            if (number <= n - KEPT_BEHIND) await fs.rm(path.join(this.entriesDir, String(number)), { force: true });
        }
    }

    async putEntry(n: number, envelope: Uint8Array, known: Anchor) {
        await writeSafely(path.join(this.entriesDir, String(n)), envelope);
        await this.keepKnown(known);
    }

    close() { /* nothing is held open */ }
}
