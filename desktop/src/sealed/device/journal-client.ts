/** A device's side of the journal's HTTP interface. Every request is signed. */
import { CALL_WAIT_MS } from '../../shared/sealed/calls';
import { ListedFile, versionOf } from '../../shared/sealed/files';
import { concatBytes, toBase64Url } from '../../shared/sealed/bytes';
import { Step, unpackSteps } from '../../shared/sealed/history';
import { packNames, unpackNames } from '../../shared/sealed/parts';
import { frame, readFrames, signRequest } from '../../shared/sealed/wire';

const TIMEOUT_MS = 30_000;
/** Files are larger than saves. */
const FILE_TIMEOUT_MS = 120_000;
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

/** A copy of the database as the journal holds it. */
export interface Copy {
    envelope: Uint8Array;
    /** The names of its parts, packed, when it came in parts. */
    list?: Uint8Array;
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

/** A new device's calls, before it has any device of the organisation behind it. */
export interface JoinState {
    approver?: { device: string; publicKeys: string; nonce: string };
    /** The join code, sealed to the new device. */
    ticket?: string;
}

const json = (method: string, body: object): RequestInit =>
    ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

export async function askToJoin(origin: string, organisation: string, asking: { device: string; publicKeys: string; commitment: string },
    send: typeof fetch = fetch): Promise<{ request: string; clinic: string }> {
    return (await unsigned(send, `${origin}/v1/organisations/${organisation}/joins`, json('POST', asking))).json();
}

/** Every request about a join names the organisation, so that it can be routed to where the join is held. */
const joinUrl = (origin: string, organisation: string, request: string) =>
    `${origin}/v1/organisations/${organisation}/joins/${request}`;

export async function readJoin(origin: string, organisation: string, request: string, send: typeof fetch = fetch): Promise<JoinState> {
    return (await unsigned(send, joinUrl(origin, organisation, request), { method: 'GET' })).json();
}

export async function revealJoinNonce(origin: string, organisation: string, request: string, nonce: string,
    send: typeof fetch = fetch): Promise<void> {
    await unsigned(send, `${joinUrl(origin, organisation, request)}/nonce`, json('PUT', { nonce }));
}

export async function endJoin(origin: string, organisation: string, request: string, send: typeof fetch = fetch): Promise<void> {
    await unsigned(send, joinUrl(origin, organisation, request), { method: 'DELETE' });
}

/** A new device as the organisation's devices see it waiting. */
export interface WaitingJoin {
    request: string;
    device: string;
    publicKeys: string;
    commitment: string;
    /** The device that has taken it up, if any. */
    approver?: string;
    /** What the commitment was to, once revealed. */
    nonce?: string;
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
        // It does not know whether the save is kept: the same one is sent again.
        if (response.status === 503) throw new Unreachable();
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
    async snapshot(newer = 0): Promise<Copy | null> {
        const response = await this.send('GET', `snapshot?parts=1${newer ? `&newer=${newer}` : ''}`, undefined, null);
        if (response.status === 404) return null;
        const [envelope, list] = readFrames(await read(await this.expect(Promise.resolve(response))));
        return { envelope, list };
    }

    /** Its parts go first. */
    async putSnapshot(envelope: Uint8Array, names: string[]): Promise<void> {
        await this.expect(this.send('PUT', 'snapshot?parts=1', concatBytes([frame(envelope), frame(packNames(names))]), null));
    }

    /** Of the parts named, those the journal does not have. It keeps the others for a day. */
    async missingParts(names: string[]): Promise<string[]> {
        return unpackNames(await read(await this.expect(this.send('POST', 'parts/missing', packNames(names)))));
    }

    async part(name: string): Promise<Uint8Array> {
        const response = await this.expect(this.send('GET', `parts/${name}`, undefined, AbortSignal.timeout(FILE_TIMEOUT_MS)));
        // The connection can also go half way through one.
        return read(response).catch(() => { throw new Unreachable(); });
    }

    async putPart(name: string, sealed: Uint8Array): Promise<void> {
        await this.expect(this.send('PUT', `parts/${name}`, sealed, AbortSignal.timeout(FILE_TIMEOUT_MS)));
    }

    /** Files the sealed recovery of a recovery device already on the clinic's list. */
    async putRecovery(holder: string, locator: string, sealed: Uint8Array): Promise<void> {
        await this.expect(this.send('PUT', `recovery/${locator}?device=${holder}`, sealed));
    }

    /** The clinic's Organisation ID, made the first time it is asked for. */
    async organisation(): Promise<string> {
        const response = await this.expect(this.send('POST', 'organisation'));
        return (await response.json()).organisation;
    }

    /** The service's half of the key to what this device keeps, until the device is removed. */
    async half(publicKeys: Uint8Array): Promise<Uint8Array> {
        return read(await this.expect(this.send('GET', `half?keys=${toBase64Url(publicKeys)}`)));
    }

    async joins(): Promise<WaitingJoin[]> {
        return (await this.expect(this.send('GET', 'joins'))).json();
    }

    async reviewJoin(request: string, nonce: string): Promise<void> {
        const body = new TextEncoder().encode(JSON.stringify({ nonce }));
        await this.expect(this.send('PUT', `joins/${request}/review`, body, undefined, false, 'application/json'));
    }

    async answerJoin(request: string, ticket: Uint8Array): Promise<void> {
        await this.expect(this.send('PUT', `joins/${request}/ticket`, ticket));
    }

    async refuseJoin(request: string): Promise<void> {
        await this.expect(this.send('DELETE', `joins/${request}`));
    }

    async file(name: string): Promise<Uint8Array | null> {
        const response = await this.send('GET', `files/${name}`, undefined, AbortSignal.timeout(FILE_TIMEOUT_MS));
        if (response.status === 204) return null;
        return read(await this.expect(Promise.resolve(response)));
    }

    /** Writes a file over the contents last read, or null for none. False when another device was first. */
    async putFile(name: string, contents: Uint8Array, over: Uint8Array | null): Promise<boolean> {
        const response = await this.send('PUT', `files/${name}?version=${await versionOf(over)}`, contents, AbortSignal.timeout(FILE_TIMEOUT_MS));
        if (response.status === 409) return false;
        await this.expect(Promise.resolve(response));
        return true;
    }

    async removeFile(name: string): Promise<void> {
        await this.expect(this.send('DELETE', `files/${name}`));
    }

    async files(): Promise<ListedFile[]> {
        return (await (await this.expect(this.send('GET', 'files'))).json()).files;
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
        return Math.floor(this.nowMs() / 1000);
    }

    nowMs(): number {
        return Date.now() + this.clockOffset * 1000;
    }

    private async expect(sending: Promise<Response>): Promise<Response> {
        const response = await sending;
        if (!response.ok) throw await refusal(response);
        return response;
    }

    private async send(method: string, target: string, body?: Uint8Array, signal?: AbortSignal | null, retried = false,
        type = OCTETS): Promise<Response> {
        const { origin, clinic, device, signingKey } = this.options;
        const url = `/v1/clinics/${clinic}/${target}`;
        const time = this.now();
        const headers: Record<string, string> = { authorization: await signRequest(signingKey, { method, url, device, time }) };
        if (body) headers['content-type'] = type;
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
                return this.send(method, target, body, signal, true, type);
            }
        }
        return response;
    }
}
