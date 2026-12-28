/**
 * Records other hospitals sent under a patient's consent. They never enter the
 * shared records, whose old saves are kept for good: each consent artefact has
 * a file under a random key of its own, and an index holds those keys. Dropping
 * a key forgets its file. The clinic computer keeps the files itself; browsers
 * keep them on our service, sealed, for every approved device.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { FideliusService } from '../../main/services/FideliusService';
import { KEEP_MS, REQUEST_MS, type OutsideFile, type OutsideRecord, type OutsideRecords, type RequestPair } from './outside';

/** Where the files are. Several devices may change them at once. */
export interface OutsideFolder {
    read(name: string): Promise<Uint8Array | null>;
    /** Writes over the contents last read, or null for none. False when another device was first. */
    write(name: string, contents: Uint8Array, over: Uint8Array | null): Promise<boolean>;
    remove(name: string): Promise<void>;
    /** The files written longer than `ms` ago. */
    olderThan(ms: number): Promise<string[]>;
}

export interface OutsideOptions {
    folder: OutsideFolder;
    /** Seals the index, for whoever may read what the files hold. */
    seal(plain: Buffer): Uint8Array | Promise<Uint8Array>;
    open(sealed: Uint8Array): Uint8Array | Promise<Uint8Array>;
    /** How many devices have been removed: the index is sealed again after each. */
    epoch?: () => number;
    now?: () => number;
}

interface Held extends Omit<OutsideFile, 'artefactId'> {
    key: string;
    name: string;
    /** When its oldest record came. */
    oldest?: number;
}

interface Index {
    files: Record<string, Held>;
    requests: Record<string, RequestPair & { made: number; pages: number[] }>;
    epoch?: number;
}

/** What a change to the index leaves to do to the files. */
interface Step {
    /** New files, which go again if the change does not count. */
    written: string[];
    /** Files to remove once it does. */
    spent: string[];
}

const INDEX = 'index';
/** Long enough for any device to have named a file it wrote. */
const UNNAMED_MS = 60 * 60 * 1000;
const ATTEMPTS = 12;

const digest = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

export function outsideRecords({ folder, seal, open, epoch = () => 0, now = Date.now }: OutsideOptions): OutsideRecords {
    let tail: Promise<unknown> = Promise.resolve();
    /** One change at a time on this device; `change` sees to the others. */
    const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
        const result = tail.then(work);
        tail = result.catch(() => undefined);
        return result;
    };

    const load = async (): Promise<{ index: Index; sealed: Uint8Array | null }> => {
        const sealed = await folder.read(INDEX);
        return { sealed, index: sealed ? JSON.parse(Buffer.from(await open(sealed)).toString('utf8')) : { files: {}, requests: {} } };
    };

    /** Null when the file is not there, or is not what was written. */
    const contents = async (artefactId: string, held: Held): Promise<OutsideRecord[] | null> => {
        const sealed = await folder.read(held.name);
        if (!sealed) return null;
        try {
            const decipher = createDecipheriv('aes-256-gcm', Buffer.from(held.key, 'base64'), sealed.subarray(0, 12));
            decipher.setAAD(Buffer.from(artefactId));
            decipher.setAuthTag(sealed.subarray(12, 28));
            return JSON.parse(Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]).toString('utf8'));
        } catch {
            console.warn('[sealed] a file of outside records could not be opened');
            return null;
        }
    };

    /** Always a new file under a new key, so that the index alone says what counts. */
    const write = async (artefactId: string, file: Omit<OutsideFile, 'artefactId'>, records: OutsideRecord[], step: Step): Promise<Held> => {
        const key = randomBytes(32);
        const name = randomBytes(16).toString('hex');
        const iv = randomBytes(12);
        const cipher = createCipheriv('aes-256-gcm', key, iv);
        cipher.setAAD(Buffer.from(artefactId));
        const body = Buffer.concat([cipher.update(JSON.stringify(records), 'utf8'), cipher.final()]);
        step.written.push(name);
        await folder.write(name, Buffer.concat([iv, cipher.getAuthTag(), body]), null);
        const oldest = Math.min(...records.map((record) => Date.parse(record.fetchedAt)));
        return { ...file, key: key.toString('base64'), name, oldest };
    };

    const removeQuietly = async (names: string[]) => {
        // One left behind has no key any more, and `tidy` finds it.
        for (const name of names) await folder.remove(name).catch(() => undefined);
    };

    /**
     * Changes the index, from the start again whenever another device changed
     * it first. `work` says whether there is anything to save.
     */
    const change = (work: (index: Index, step: Step) => Promise<boolean>): Promise<void> => inTurn(async () => {
        for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
            const { index, sealed } = await load();
            const step: Step = { written: [], spent: [] };
            let changed: boolean;
            try {
                changed = await work(index, step);
            } catch (error) {
                await removeQuietly(step.written);
                throw error;
            }
            if (!changed) return;
            index.epoch = epoch();
            // If no answer comes it may have counted, so nothing is taken away.
            if (await folder.write(INDEX, await seal(Buffer.from(JSON.stringify(index), 'utf8')), sealed)) {
                await removeQuietly(step.spent);
                return;
            }
            await removeQuietly(step.written);
            await new Promise((resolve) => setTimeout(resolve, Math.random() * 100 * attempt));
        }
        throw new Error('Other devices kept changing the records from other hospitals. Try again.');
    });

    const fresh = (records: OutsideRecord[]) => records.filter((record) => Date.parse(record.fetchedAt) > now() - KEEP_MS);

    return {
        add: (file, records) => change(async (index, step) => {
            const held = index.files[file.artefactId];
            const kept = held ? await contents(file.artefactId, held) ?? [] : [];
            const seen = new Set(kept.map((record) => digest(record.bundleJson)));
            const before = kept.length;
            for (const { careContextRef, bundleJson } of records) {
                if (seen.has(digest(bundleJson))) continue;
                seen.add(digest(bundleJson));
                kept.push({ id: randomBytes(8).toString('hex'), careContextRef, bundleJson, fetchedAt: new Date(now()).toISOString() });
            }
            if (kept.length === before) return false;
            const { artefactId, ...rest } = file;
            index.files[artefactId] = await write(artefactId, rest, kept, step);
            if (held) step.spent.push(held.name);
            return true;
        }),

        files: async () => Object.entries((await load()).index.files)
            .map(([artefactId, { consentId, facilityId, at }]) => ({ artefactId, consentId, facilityId, at })),

        read: async (artefactId) => {
            for (let name = ''; ;) {
                const held = (await load()).index.files[artefactId];
                // Gone, or still not there under the name just tried.
                if (!held || held.name === name) return [];
                const records = await contents(artefactId, held);
                if (records) return fresh(records);
                // Another device may have just put a new file in its place.
                name = held.name;
            }
        },

        remove: async (artefactIds) => {
            if (!artefactIds.length) return;
            await change(async (index, step) => {
                const there = artefactIds.filter((id) => index.files[id]);
                for (const id of there) {
                    step.spent.push(index.files[id].name);
                    delete index.files[id];
                }
                return there.length > 0;
            });
        },

        tidy: async () => {
            // Listed before the index is read, which then names every one that counts.
            const old = await folder.olderThan(UNNAMED_MS);
            let named = new Set<string>();
            await change(async (index, step) => {
                // A device removed since then may hold the key this was sealed under.
                let changed = index.epoch !== undefined && index.epoch !== epoch();
                for (const [artefactId, held] of Object.entries(index.files)) {
                    if (held.oldest !== undefined && held.oldest > now() - KEEP_MS) continue;
                    const records = await contents(artefactId, held) ?? [];
                    const kept = fresh(records);
                    if (kept.length && kept.length === records.length) continue;
                    if (kept.length) index.files[artefactId] = await write(artefactId, held, kept, step);
                    else delete index.files[artefactId];
                    step.spent.push(held.name);
                    changed = true;
                }
                for (const [id, request] of Object.entries(index.requests)) {
                    if (request.made > now() - REQUEST_MS) continue;
                    delete index.requests[id];
                    changed = true;
                }
                named = new Set([INDEX, ...step.spent, ...Object.values(index.files).map((held) => held.name)]);
                return changed;
            });
            await removeQuietly(old.filter((name) => !named.has(name)));
        },

        newRequest: async (requestId) => {
            const { keyMaterial, privateKeyPem } = new FideliusService({ nowMs: now }).generateKeyMaterial();
            await change(async (index) => {
                index.requests[requestId] = { privatePem: privateKeyPem, nonce: keyMaterial.nonce, made: now(), pages: [] };
                return true;
            });
            return keyMaterial;
        },

        request: async (requestId) => {
            const held = (await load()).index.requests[requestId];
            return held && held.made > now() - REQUEST_MS ? { privatePem: held.privatePem, nonce: held.nonce } : null;
        },

        pageKept: (requestId, page, count) => change(async (index) => {
            const held = index.requests[requestId];
            if (!held) return false;
            held.pages = [...new Set([...held.pages, page])];
            if (held.pages.length >= count) delete index.requests[requestId];
            return true;
        }),

        endRequest: (requestId) => change(async (index) => {
            if (!index.requests[requestId]) return false;
            delete index.requests[requestId];
            return true;
        })
    };
}
