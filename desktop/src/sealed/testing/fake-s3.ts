/**
 * The few S3 requests the journal makes, answered from memory: create only if
 * absent, read and delete. It refuses a request with no signature, and can be
 * made to fail or to lose its answer.
 */
import { createServer, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

export interface FakeS3 {
    url: string;
    objects: Map<string, Buffer>;
    /** "PUT sealed/clinic-1/entries/000000000001", in the order they came. */
    requests: string[];
    /** Answers this status, or `lost`: does the work and drops the connection. Null answers as usual. */
    fail: ((method: string, key: string) => number | 'lost' | null) | null;
    /** Writes everything held under `prefix` into `folder`, as `aws s3 sync` to a new server does. */
    restore(folder: string, prefix?: string): Promise<void>;
    close(): Promise<void>;
}

export async function fakeS3(): Promise<FakeS3> {
    const objects = new Map<string, Buffer>();
    const requests: string[] = [];
    let server: Server;
    const fake: FakeS3 = {
        url: '', objects, requests, fail: null,
        async restore(folder, prefix = 'sealed/') {
            for (const [key, contents] of objects) {
                if (!key.startsWith(prefix)) continue;
                const file = path.join(folder, key.slice(prefix.length));
                await fs.mkdir(path.dirname(file), { recursive: true });
                await fs.writeFile(file, contents);
            }
        },
        close: () => new Promise((done) => { server.closeAllConnections(); server.close(() => done()); })
    };
    server = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on('data', (chunk) => chunks.push(chunk));
        request.on('end', () => {
            const key = decodeURIComponent(request.url!.slice(1));
            const method = request.method!;
            requests.push(`${method} ${key}`);
            if (!request.headers.authorization?.startsWith('AWS4-HMAC-SHA256 Credential=')) return response.writeHead(403).end();
            const failure = fake.fail?.(method, key) ?? null;
            if (typeof failure === 'number') return response.writeHead(failure).end();
            let status = 200;
            let body: Buffer | undefined;
            if (method === 'PUT') {
                if (request.headers['if-none-match'] === '*' && objects.has(key)) status = 412;
                else objects.set(key, Buffer.concat(chunks));
            } else if (method === 'GET') {
                body = objects.get(key);
                if (!body) status = 404;
            } else {
                objects.delete(key);
                status = 204;
            }
            if (failure === 'lost') return request.socket.destroy();
            return response.writeHead(status).end(body);
        });
    });
    await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening));
    fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return fake;
}
