/**
 * Runs NalamDesk's screens on a sealed device: their requests go to the records
 * worker, and local saves reach every open events stream.
 */
import type { ServerTransport, TransportRequest, TransportResponse } from '../../shared/server-client';
import { topicsForMethod } from '../../server/events';
import type { ClinicComputer, DesktopConnector } from '../../shared/sealed/connector';
import { OUTDATED, UPDATE_APP } from '../../shared/sealed/connector';
import type { SealedSettings } from '../../shared/sealed/devices-screen';
import { RecordsClient } from '../worker/records-client';
import { apartText } from '../offline/banner';
import { type AskRecords, clinicComputer } from './clinic-computer';
import { sealedSettings } from './settings-bridge';
import { waking } from './waking';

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

/** Across the top while this device is cut off. Styled by property: the page allows no inline styles. */
let banner: HTMLAnchorElement | null = null;
function tellApart(apart: { cutOff: boolean; saves: number }) {
    const text = apartText(apart);
    if (!text) {
        banner?.remove();
        banner = null;
        return;
    }
    if (!banner) {
        banner = document.createElement('a');
        banner.href = '/app.html';
        banner.setAttribute('role', 'status');
        Object.assign(banner.style, {
            position: 'fixed', left: '0', right: '0', bottom: '0', zIndex: '2147483647', padding: '8px 12px',
            background: '#fff3cd', color: '#3d2f00', textAlign: 'center', font: '600 14px system-ui, sans-serif'
        });
        document.body.append(banner);
    }
    banner.textContent = text;
}
records.onApart = tellApart;

async function open(origin: string): Promise<void> {
    const standing = await records.request('standing', undefined);
    if (standing.state !== 'member') {
        location.replace('/app.html');
        await new Promise<void>(() => undefined);
        return;
    }
    await records.request('resume', { origin });
    tellApart(await records.request('apart', undefined));
    // Otherwise a browser may clear this device's copy and its keys, and it would
    // have to be allowed in again. Not waited for: Firefox asks the person first.
    if (!(globalThis as { nalamdeskConnector?: unknown }).nalamdeskConnector) void navigator.storage?.persist?.().catch(() => undefined);
}

declare const __SEALED_OFFLINE__: boolean;
// Not in the desktop app, which carries its own pages.
if (__SEALED_OFFLINE__ && !(globalThis as { nalamdeskConnector?: unknown }).nalamdeskConnector) {
    void navigator.serviceWorker?.register('/sw.js').catch((error) => console.warn('[sealed] the pages were not kept', error));
}

/**
 * A failure to open is not for good: another tab closes, or the internet comes
 * back. The next request tries again, and until one succeeds `problem` says why.
 */
let opening: Promise<void> | null = null;
let problem: string | null = null;
function ready(): Promise<void> {
    return opening ??= open(location.origin).then(
        () => { problem = null; },
        (error) => {
            opening = null;
            problem = String(error?.message ?? error);
            if (problem === OUTDATED && (globalThis as { nalamdeskConnector?: unknown }).nalamdeskConnector) problem = UPDATE_APP;
            console.error('[sealed] could not open the records', error);
            throw error;
        });
}

const transport: ServerTransport = {
    async request(req: TransportRequest): Promise<TransportResponse> {
        await ready();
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
const ask: AskRecords = async (op, arg) => {
    await ready();
    return records.request(op, arg);
};
const chooser = clinicComputer(ask, desktop);
const wake = waking(ask, { offline: __SEALED_OFFLINE__, desktop: !!desktop });
const settings = sealedSettings(ask, () => publish('resync', {}), wake.screen);
// This page's own choice changes what the other cards show, and no other device's save tells it.
const changed = <T>(work: Promise<T>) => work.finally(() => publish('resync', {}));
const computer: ClinicComputer = {
    status: () => chooser.status(),
    choose: () => changed(chooser.choose()),
    remove: () => changed(chooser.remove())
};

(globalThis as { nalamdeskSealed?: { transport: ServerTransport; computer: ClinicComputer; settings: SealedSettings; problem(): string | null } })
    .nalamdeskSealed = { transport, computer, settings, problem: () => problem };
// Now, so that the records are opening while the screens load. A failure is noted above.
void ready().then(() => desktop ? undefined : wake.renew()).catch((error) => console.warn('[sealed] this browser may not be woken for ABDM', error));
