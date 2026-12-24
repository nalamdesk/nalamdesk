/**
 * Runs the records code off the page's thread. The clinic's key and the
 * database live here and nowhere else in the page.
 */
import { decodeTicket } from '../../shared/sealed/ticket';
import { loadSqlite } from '../engine/load-sqlite';
import { JournalClient } from '../device/journal-client';
import { IndexedDbStore } from '../device/local-store';
import { SealedDevice } from '../device/sealed-device';
import type { OpenRequest, Reply, Request } from './protocol';
import { hashReady } from './shims/crypto';

const scope = self as unknown as { postMessage(reply: Reply): void; onmessage: ((event: MessageEvent<Request>) => void) | null; location: Location; navigator: any };

let device: SealedDevice | null = null;
let release: (() => void) | null = null;

/**
 * Two tabs writing one local copy would confuse what the device has seen, so
 * one holds the records at a time. Freed when the tab closes.
 */
function hold(name: string): Promise<void> {
    const locks = scope.navigator.locks;
    if (!locks) return Promise.resolve();
    return new Promise((resolve, reject) => {
        void locks.request(name, { ifAvailable: true }, (lock: unknown) => {
            if (!lock) {
                reject(new Error('NalamDesk is already open in another tab on this device'));
                return undefined;
            }
            resolve();
            return new Promise<void>((done) => { release = done; });
        });
    });
}

async function open(request: OpenRequest) {
    if (device) throw new Error('The records are already open');
    const ticket = decodeTicket(request.ticket);
    const name = `nalamdesk-sealed-${ticket.clinic}-${request.device}`;
    await hold(name);
    try {
        const sqlite3 = await loadSqlite(new URL('sqlite3.wasm', scope.location.href).href);
        await hashReady;
        const signingKey = await crypto.subtle.importKey('pkcs8', request.signingKey, 'Ed25519', false, ['sign']);
        const boxKey = await crypto.subtle.importKey('pkcs8', request.boxKey, 'X25519', false, ['deriveBits']);
        const opening: SealedDevice = new SealedDevice({
            sqlite3, signingKey, clinic: ticket.clinic, device: request.device, seen: ticket.seen,
            keys: ticket.keys, boxKey,
            devices: ticket.devices, former: ticket.former,
            journal: new JournalClient({ origin: request.origin, clinic: ticket.clinic, device: request.device, signingKey }),
            store: await IndexedDbStore.open(name),
            onChange: () => scope.postMessage({ event: 'changed', n: opening.at.n }),
            onAlarm: (message) => scope.postMessage({ event: 'alarm', message })
        });
        const report = await opening.open();
        device = opening;
        void opening.listen();
        return report;
    } catch (error) {
        release?.();
        throw error;
    }
}

const opened = () => {
    if (!device) throw new Error('The records are not open');
    return device;
};

function run(request: Request): Promise<unknown> | void {
    switch (request.op) {
        case 'open': return open(request.arg);
        case 'call': return opened().call(request.arg.method, request.arg.args, request.arg.actor);
        case 'fingerprint': return opened().fingerprint();
        case 'close':
            device?.close();
            device = null;
            release?.();
    }
}

scope.onmessage = async ({ data }) => {
    try {
        scope.postMessage({ id: data.id, value: await run(data) });
    } catch (error: any) {
        scope.postMessage({ id: data.id, error: String(error?.message ?? error) });
    }
};
