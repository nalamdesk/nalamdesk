/**
 * Records other hospitals sent under a patient's consent. They are kept on the
 * clinic computer only, never in the shared records, whose old saves are kept
 * for good: a file for each consent artefact under its own random key, and an
 * index of those keys wrapped by the keychain. Dropping a key forgets its file.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { FideliusService, type FideliusKeyMaterial } from '../../main/services/FideliusService';
import type { KeyWrapper } from '../../shared/sealed/connector';
import { clearUnfinished, readWhole, writeSafely } from './files';

export interface OutsideRecord {
    id: string;
    careContextRef: string | null;
    bundleJson: string;
    fetchedAt: string;
}

/** Whose records a file holds. */
export interface OutsideFile {
    artefactId: string;
    consentId: number;
    facilityId: number;
}

/** The key pair made for one records request. */
export interface RequestPair {
    privatePem: string;
    nonce: string;
}

/** Records are kept this long at most, and a request's keys two days. */
export const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
export const REQUEST_MS = 48 * 60 * 60 * 1000;

interface Index {
    files: Record<string, { consentId: number; facilityId: number; key: string; name: string }>;
    requests: Record<string, RequestPair & { made: number; pages: number[] }>;
}

export function outsideRecords(dir: string, keyStore: KeyWrapper, now: () => number = Date.now) {
    const indexFile = path.join(dir, 'index');
    let tail: Promise<unknown> = Promise.resolve();

    /** One change at a time: each reads the index and writes it back. */
    const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
        const result = tail.then(work);
        tail = result.catch(() => undefined);
        return result;
    };

    const load = async (): Promise<Index> => {
        const held = await readWhole(indexFile);
        return held ? JSON.parse(keyStore.unprotect(held).toString('utf8')) : { files: {}, requests: {} };
    };
    const save = (index: Index) => writeSafely(indexFile, keyStore.protect(Buffer.from(JSON.stringify(index), 'utf8')));

    const open = async (artefactId: string, held: Index['files'][string]): Promise<OutsideRecord[]> => {
        const sealed = await readWhole(path.join(dir, held.name));
        if (!sealed) return [];
        const decipher = createDecipheriv('aes-256-gcm', Buffer.from(held.key, 'base64'), sealed.subarray(0, 12));
        decipher.setAAD(Buffer.from(artefactId));
        decipher.setAuthTag(sealed.subarray(12, 28));
        return JSON.parse(Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]).toString('utf8'));
    };
    const write = async (artefactId: string, held: Index['files'][string], records: OutsideRecord[]) => {
        const iv = randomBytes(12);
        const cipher = createCipheriv('aes-256-gcm', Buffer.from(held.key, 'base64'), iv);
        cipher.setAAD(Buffer.from(artefactId));
        const body = Buffer.concat([cipher.update(JSON.stringify(records), 'utf8'), cipher.final()]);
        await writeSafely(path.join(dir, held.name), Buffer.concat([iv, cipher.getAuthTag(), body]));
    };

    /** The keys go first, so that a file left behind cannot be read. */
    const drop = async (index: Index, artefactIds: string[]) => {
        const names = artefactIds.flatMap((id) => index.files[id]?.name ?? []);
        for (const id of artefactIds) delete index.files[id];
        await save(index);
        for (const name of names) await fs.rm(path.join(dir, name), { force: true });
    };

    return {
        /** Adds what is not there yet, so that a second try adds nothing. */
        add: (file: OutsideFile, records: Array<{ careContextRef: string | null; bundleJson: string }>) => inTurn(async () => {
            const index = await load();
            let held = index.files[file.artefactId];
            if (!held) {
                held = index.files[file.artefactId] = {
                    consentId: file.consentId, facilityId: file.facilityId,
                    key: randomBytes(32).toString('base64'), name: randomBytes(16).toString('hex')
                };
                await save(index);
            }
            const kept = await open(file.artefactId, held);
            const digest = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
            const seen = new Set(kept.map((record) => digest(record.bundleJson)));
            for (const { careContextRef, bundleJson } of records) {
                if (seen.has(digest(bundleJson))) continue;
                seen.add(digest(bundleJson));
                kept.push({ id: randomBytes(8).toString('hex'), careContextRef, bundleJson, fetchedAt: new Date(now()).toISOString() });
            }
            await write(file.artefactId, held, kept);
        }),

        files: () => inTurn(async (): Promise<OutsideFile[]> => Object.entries((await load()).files)
            .map(([artefactId, { consentId, facilityId }]) => ({ artefactId, consentId, facilityId }))),

        read: (artefactId: string) => inTurn(async (): Promise<OutsideRecord[]> => {
            const held = (await load()).files[artefactId];
            return held ? open(artefactId, held) : [];
        }),

        remove: (artefactIds: string[]) => inTurn(async () => {
            if (artefactIds.length) await drop(await load(), artefactIds);
        }),

        /** Records past their time, old requests' keys, and files with no key. */
        tidy: () => inTurn(async () => {
            const index = await load();
            const spent: string[] = [];
            for (const [artefactId, held] of Object.entries(index.files)) {
                const records = await open(artefactId, held);
                const fresh = records.filter((record) => Date.parse(record.fetchedAt) > now() - KEEP_MS);
                if (fresh.length === records.length) continue;
                if (fresh.length) await write(artefactId, held, fresh);
                else spent.push(artefactId);
            }
            const old = Object.keys(index.requests).filter((id) => index.requests[id].made <= now() - REQUEST_MS);
            for (const id of old) delete index.requests[id];
            if (spent.length || old.length) await drop(index, spent);
            const named = new Set(['index', ...Object.values(index.files).map((held) => held.name)]);
            const names = await fs.readdir(dir).catch((error: any) => {
                if (error?.code === 'ENOENT') return [] as string[];
                throw error;
            });
            await clearUnfinished(dir);
            for (const name of names) if (!named.has(name)) await fs.rm(path.join(dir, name), { force: true });
        }),

        /** A fresh key pair and nonce for one records request, kept before it is sent. */
        newRequest: (requestId: string) => inTurn(async (): Promise<FideliusKeyMaterial> => {
            const { keyMaterial, privateKeyPem } = new FideliusService({ nowMs: now }).generateKeyMaterial();
            const index = await load();
            index.requests[requestId] = { privatePem: privateKeyPem, nonce: keyMaterial.nonce, made: now(), pages: [] };
            await save(index);
            return keyMaterial;
        }),

        request: (requestId: string) => inTurn(async (): Promise<RequestPair | null> => {
            const held = (await load()).requests[requestId];
            return held && held.made > now() - REQUEST_MS ? { privatePem: held.privatePem, nonce: held.nonce } : null;
        }),

        /** Notes a page as kept; the keys go once every page has been. */
        pageKept: (requestId: string, page: number, count: number) => inTurn(async () => {
            const index = await load();
            const held = index.requests[requestId];
            if (!held) return;
            held.pages = [...new Set([...held.pages, page])];
            if (held.pages.length >= count) delete index.requests[requestId];
            await save(index);
        }),

        endRequest: (requestId: string) => inTurn(async () => {
            const index = await load();
            if (!index.requests[requestId]) return;
            delete index.requests[requestId];
            await save(index);
        }),

        clear: () => inTurn(() => fs.rm(dir, { recursive: true, force: true }))
    };
}

export type OutsideRecords = ReturnType<typeof outsideRecords>;
