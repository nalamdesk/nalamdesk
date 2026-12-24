/**
 * Starts the sealed journal. Off unless NALAMDESK_SEALED_RECORDS=1: sealed
 * records are still being built and must not hold real patient data.
 *
 *     NALAMDESK_SEALED_RECORDS=1 NALAMDESK_SEALED_DATA=/var/lib/journal node main.js
 *
 * NALAMDESK_SEALED_WEB may name a built web folder to serve beside it. It
 * listens for plain HTTP on this computer; put TLS in front of it, which a
 * browser also needs before it will open sealed records.
 */
import * as path from 'node:path';
import { createJournalServer } from './http';
import { Journal } from './journal';
import { JournalStore } from './store';

export function readSettings(env: NodeJS.ProcessEnv) {
    if (env['NALAMDESK_SEALED_RECORDS'] !== '1') {
        throw new Error('Sealed records are switched off. Set NALAMDESK_SEALED_RECORDS=1 to try them with made-up data.');
    }
    const data = env['NALAMDESK_SEALED_DATA'];
    if (!data) throw new Error('Set NALAMDESK_SEALED_DATA to the folder that holds the journal');
    const port = Number(env['NALAMDESK_SEALED_PORT'] ?? 3900);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('NALAMDESK_SEALED_PORT is not a port');
    return { data, port, host: env['NALAMDESK_SEALED_HOST'] ?? '127.0.0.1', webRoot: env['NALAMDESK_SEALED_WEB'] || undefined };
}

export async function start(env: NodeJS.ProcessEnv = process.env) {
    const { data, port, host, webRoot } = readSettings(env);
    const app = createJournalServer(new Journal(new JournalStore(data)), { webRoot: webRoot && path.resolve(webRoot) });
    const address = await app.listen({ port, host });
    console.log(`[journal] listening on ${address}`);
    return { app, address };
}

if (require.main === module) {
    start().catch((error) => {
        console.error(error.message);
        process.exit(1);
    });
}
