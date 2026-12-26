/** A device's side of the journal's HTTP interface. Every request is signed. */
import { CALL_WAIT_MS } from '../../shared/sealed/calls';
import { Step, unpackSteps } from '../../shared/sealed/history';
import { readFrames, signRequest } from '../../shared/sealed/wire';

const TIMEOUT_MS = 30_000;
const OCTETS = 'application/octet-stream';

/** The journal could not be reached, or did not answer in time. */
export class Unreachable extends Error {
    constructor() {
        super('No connection to the service');
        this.name = 'Unreachable';
    }
}

export class JournalError extends Error {
    constructor(message: string, readonly status: number) {
        super(message);
        this.name = 'JournalError';
    }
}

export type AppendResult = { stored: true } | { stored: false; missed: Uint8Array[] };

export interface JournalClientOptions {
    /** For example `https://records.example.in`, with no path after it. */
    origin: string;
    clinic: string;
    device: string;
    signingKey: CryptoKey;
    fetch?: typeof fetch;
}

const read = async (response: Response) => new Uint8Array(await response.arrayBuffer());

const refusal = async (response: Response) => {
    const body = await response.json().catch(() => ({}));
    return new JournalError(body.error ?? `The service answered ${response.status}`, response.status);
};

/** A request with no clinic device behind it. */
async function unsigned(send: typeof fetch, url: string, init: RequestInit): Promise<Response> {
    let response: Response;
    try {
        response = await send(url, { ...init, cache: 'no-store', signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch {
        throw new Unreachable();
    }
    if (!response.ok) throw await refusal(response);
    return response;
}

/** Creates a clinic. Tried again if no answer comes: the service takes it once. */
export async function sendSignUp(origin: string, invite: string, body: object, send: typeof fetch = fetch): Promise<void> {
    const init = { method: 'POST', headers: { authorization: `Invite ${invite}`, 'content-type': 'application/json' }, body: JSON.stringify(body) };
    for (let attempt = 1; ; attempt++) {
        try {
            await unsigned(send, `${origin}/v1/clinics`, init);
            return;
        } catch (error) {
            if (!(error instanceof Unreachable) || attempt === 3) throw error;
            await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
        }
    }
}

export async function fetchRecovery(origin: string, locator: string, send: typeof fetch = fetch): Promise<Uint8Array> {
    return read(await unsigned(send, `${origin}/v1/recovery/${locator}`, { method: 'GET' }));
}

export class JournalClient {
    /** Seconds to add to this device's clock to match the journal's. */
    private clockOffset = 0;

    constructor(private readonly options: JournalClientOptions) { }

    async entriesAfter(n: number): Promise<Uint8Array[]> {
        return readFrames(await read(await this.expect(this.send('GET', `entries?after=${n}`))));
    }

    /** The history's steps after entry `n`, without the entries. */
    async chainAfter(n: number): Promise<Step[]> {
        return unpackSteps(await read(await this.expect(this.send('GET', `chain?after=${n}`))));
    }

    /** One entry, or undefined past the end. */
    async entry(n: number): Promise<Uint8Array | undefined> {
        return readFrames(await read(await this.expect(this.send('GET', `entries?after=${n - 1}&limit=1`))))[0];
    }

    /** On refusal, `missed` holds the entries after `after`. */
    async append(envelope: Uint8Array, after: number): Promise<AppendResult> {
        const response = await this.send('POST', `entries?after=${after}`, envelope);
        if (response.status === 201) return { stored: true };
        if (response.status === 409) return { stored: false, missed: readFrames(await read(response)) };
        throw await refusal(response);
    }

    /** Sends an entry the journal no longer holds. False when something else has its place. */
    async giveBack(envelope: Uint8Array): Promise<boolean> {
        const response = await this.send('PUT', 'entries', envelope);
        if (response.status === 201) return true;
        if (response.status === 409) return false;
        throw await refusal(response);
    }

    /** Waits for this device's turn and returns what it missed. */
    async turn(after: number): Promise<Uint8Array[]> {
        return readFrames(await read(await this.expect(this.send('POST', `turn?after=${after}`))));
    }

    /** Null when the clinic has none, or none past entry `newer`. */
    async snapshot(newer = 0): Promise<Uint8Array | null> {
        const response = await this.send('GET', newer ? `snapshot?newer=${newer}` : 'snapshot', undefined, null);
        if (response.status === 404) return null;
        return read(await this.expect(Promise.resolve(response)));
    }

    async putSnapshot(envelope: Uint8Array): Promise<void> {
        await this.expect(this.send('PUT', 'snapshot', envelope, null));
    }

    /** Files the sealed recovery of a recovery device already on the clinic's list. */
    async putRecovery(holder: string, locator: string, sealed: Uint8Array): Promise<void> {
        await this.expect(this.send('PUT', `recovery/${locator}?device=${holder}`, sealed));
    }

    /** A response that stays open and carries each new entry. */
    live(after: number, signal: AbortSignal): Promise<Response> {
        return this.expect(this.send('GET', `live?after=${after}`, undefined, signal));
    }

    /** Sends a sealed call to another device and waits for its sealed reply. */
    async call(to: string, envelope: Uint8Array): Promise<Uint8Array> {
        return read(await this.expect(this.send('POST', `calls/${to}`, envelope, AbortSignal.timeout(CALL_WAIT_MS + 10_000))));
    }

    /** A response that stays open and carries each call for this device. */
    calls(signal: AbortSignal): Promise<Response> {
        return this.expect(this.send('GET', 'calls', undefined, signal));
    }

    async reply(id: string, sealed: Uint8Array): Promise<void> {
        await this.expect(this.send('POST', `calls/${id}/reply`, sealed, AbortSignal.timeout(CALL_WAIT_MS)));
    }

    /** Seconds since 1970 as far as this device knows, set right by the journal when far out. */
    now(): number {
        return Math.floor(Date.now() / 1000) + this.clockOffset;
    }

    private async expect(sending: Promise<Response>): Promise<Response> {
        const response = await sending;
        if (!response.ok) throw await refusal(response);
        return response;
    }

    private async send(method: string, target: string, body?: Uint8Array, signal?: AbortSignal | null, retried = false): Promise<Response> {
        const { origin, clinic, device, signingKey } = this.options;
        const url = `/v1/clinics/${clinic}/${target}`;
        const time = this.now();
        const headers: Record<string, string> = { authorization: await signRequest(signingKey, { method, url, device, time }) };
        if (body) headers['content-type'] = OCTETS;
        let response: Response;
        try {
            response = await (this.options.fetch ?? fetch)(origin + url, {
                method, headers, body: body as BodyInit | undefined, cache: 'no-store',
                // Snapshots are large and the live stream stays open: no time limit for those.
                signal: signal === undefined ? AbortSignal.timeout(TIMEOUT_MS) : signal
            });
        } catch {
            throw new Unreachable();
        }
        // A wrong clock on the device: take the journal's and try once more.
        if (response.status === 401 && !retried) {
            const said = /^Clock (\d+)$/.exec((await response.clone().json().catch(() => ({}))).error ?? '');
            if (said) {
                this.clockOffset = Number(said[1]) - Math.floor(Date.now() / 1000);
                return this.send(method, target, body, signal, true);
            }
        }
        return response;
    }
}
