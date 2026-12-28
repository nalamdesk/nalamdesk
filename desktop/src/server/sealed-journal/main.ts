/**
 * Starts the sealed journal. Off unless NALAMDESK_SEALED_RECORDS=1: sealed
 * records are still being built and must not hold real patient data.
 *
 *     NALAMDESK_SEALED_RECORDS=1 NALAMDESK_SEALED_DATA=/var/lib/journal node main.js
 *
 * NALAMDESK_SEALED_WEB may name a built web folder to serve beside it, and
 * NALAMDESK_RELAY_URL and NALAMDESK_BOOKING_API_URL what it was built with.
 * NALAMDESK_MAILBOX_URL is where the relay's links to large mail lead. It
 * listens for plain HTTP on this computer; put TLS in front of it, which a
 * browser also needs before it will open sealed records.
 */
import * as path from 'node:path';
import { CLINIC_REQUESTS_PER_MINUTE, createJournalServer } from './http';
import { CLINIC_BYTES, Journal } from './journal';
import { JournalStore } from './store';

export function readSettings(env: NodeJS.ProcessEnv) {
    if (env['NALAMDESK_SEALED_RECORDS'] !== '1') {
        throw new Error('Sealed records are switched off. Set NALAMDESK_SEALED_RECORDS=1 to try them with made-up data.');
    }
    const data = env['NALAMDESK_SEALED_DATA'];
    if (!data) throw new Error('Set NALAMDESK_SEALED_DATA to the folder that holds the journal');
    const port = Number(env['NALAMDESK_SEALED_PORT'] ?? 3900);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('NALAMDESK_SEALED_PORT is not a port');
    const limit = (name: string, fallback: number) => {
        const value = Number(env[name] || fallback);
        if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a whole number above zero`);
        return value;
    };
    const cloud = ['NALAMDESK_RELAY_URL', 'NALAMDESK_BOOKING_API_URL', 'NALAMDESK_MAILBOX_URL']
        .map((name) => env[name]).filter((url) => !!url).map((url) => new URL(url!).origin);
    return {
        cloud, data, port, host: env['NALAMDESK_SEALED_HOST'] ?? '127.0.0.1', webRoot: env['NALAMDESK_SEALED_WEB'] || undefined,
        clinicBytes: limit('NALAMDESK_SEALED_CLINIC_BYTES', CLINIC_BYTES),
        perMinute: limit('NALAMDESK_SEALED_CLINIC_REQUESTS', CLINIC_REQUESTS_PER_MINUTE)
    };
}

export async function start(env: NodeJS.ProcessEnv = process.env) {
    const { cloud, data, port, host, webRoot, clinicBytes, perMinute } = readSettings(env);
    const journal = new Journal(new JournalStore(data), undefined, undefined, clinicBytes);
    const app = createJournalServer(journal, { webRoot: webRoot && path.resolve(webRoot), cloud, perMinute });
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
