/**
 * Runs NalamDesk's screens on a sealed device: their requests go to the records
 * worker, and local saves reach every open events stream.
 */
import type { ServerTransport, TransportRequest, TransportResponse } from '../../shared/server-client';
import { topicsForMethod } from '../../server/events';
import type { ClinicComputer, DesktopConnector } from '../../shared/sealed/connector';
import { RecordsClient } from '../worker/records-client';
import { clinicComputer } from './clinic-computer';

const records = new RecordsClient('/records.worker.js');
const streams = new Set<(text: string) => void>();

function publish(topic: string, data: unknown) {
    const frame = `event: ${topic}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const write of [...streams]) {
        try {
            write(frame);
        } catch {
            // A failed write is dropped; the stream ends on its abort.
        }
    }
}

records.onChange = () => publish('resync', {});

async function open(origin: string): Promise<void> {
    const standing = await records.request('standing', undefined);
    if (standing.state !== 'member') {
        location.replace('/app.html');
        await new Promise<void>(() => undefined);
        return;
    }
    await records.request('resume', { origin });
}

const ready = open(location.origin);

const transport: ServerTransport = {
    async request(req: TransportRequest): Promise<TransportResponse> {
        await ready;
        const response = await records.request('http', req);
        const path = req.path.split('?')[0];
        if (req.method === 'POST' && path.startsWith('/api/ipc/')
            && response.status >= 200 && response.status < 300) {
            const method = decodeURIComponent(path.slice('/api/ipc/'.length));
            for (const topic of topicsForMethod(method)) publish(topic, { method });
        }
        return response;
    },
    stream(_req: TransportRequest, onChunk: (text: string) => void, signal: AbortSignal): Promise<{ status: number; body?: string }> {
        return new Promise((resolve) => {
            if (signal.aborted) {
                resolve({ status: 200 });
                return;
            }
            let closed = false;
            const write = (text: string) => {
                if (!closed) onChunk(text);
            };
            streams.add(write);
            write(':\n\n');
            const stop = () => {
                if (closed) return;
                closed = true;
                streams.delete(write);
                resolve({ status: 200 });
            };
            signal.addEventListener('abort', stop, { once: true });
        });
    }
};

// Only the desktop app gives its pages a connector of their own.
const desktop = (globalThis as { nalamdeskConnector?: DesktopConnector }).nalamdeskConnector;
const chooser = clinicComputer(async (op, arg) => {
    await ready;
    return records.request(op, arg);
}, desktop);
// This page's own choice changes what the other cards show, and no other device's save tells it.
const changed = <T>(work: Promise<T>) => work.finally(() => publish('resync', {}));
const computer: ClinicComputer = {
    status: () => chooser.status(),
    choose: () => changed(chooser.choose()),
    remove: () => changed(chooser.remove())
};

(globalThis as { nalamdeskSealed?: { transport: ServerTransport; computer: ClinicComputer } }).nalamdeskSealed = { transport, computer };
void ready.catch((error) => console.error('[sealed] could not open the records', error));
