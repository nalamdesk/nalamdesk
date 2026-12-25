/**
 * Both ends of a call: a device asking the clinic computer for something that
 * needs an outside connection, and the clinic computer taking calls. Who may
 * ask for what is for the handler: here a call is only known to be genuine,
 * meant for this device, fresh and new.
 */
import { toBase64Url } from '../../shared/sealed/bytes';
import { CallBody, CallReply, MAX_CALL_BYTES, MAX_REPLY_BYTES, openCall, readCallHeader, sealCall, verifyCall } from '../../shared/sealed/calls';
import { signingKeyOf } from '../../shared/sealed/keys';
import { FrameReader } from '../../shared/sealed/wire';
import { JournalClient, JournalError, Unreachable } from './journal-client';

export const NOT_CONNECTED = 'The clinic computer is off or offline. Turn it on, then try again.';
export const NO_ANSWER = 'The clinic computer did not answer in time. Check whether it was done before trying again.';
export const WRONG_CLOCK = 'This device and the clinic computer disagree about the time. Set both to set the time automatically, then try again.';
const CUT_OFF = 'No connection to the service. Check whether it was done before trying again.';
const BUSY = 'Too many requests are waiting for the clinic computer. Try again in a moment.';

/** A call made longer ago than this is refused. */
const OLDEST_SECONDS = 60;
export const JUST_STARTED = 'The clinic computer has only just started. Check whether it was done before trying again.';
/** How far ahead of the clinic computer's clock a sender's may be. */
const AHEAD_SECONDS = 10;
/** The journal sends something at least every 25 seconds. */
const QUIET_MS = 60_000;

export interface CallContext {
    clinic: string;
    device: string;
    signingKey: CryptoKey;
    /** X25519, for opening what is sealed to this device. */
    boxKey: CryptoKey;
    journal: JournalClient;
    /** The current devices' public keys, as far as this device's history goes. */
    devices(): Record<string, Uint8Array>;
    /** The number of the last save this device holds. */
    at(): number;
    /** Catches up to save `n`, or gives up after a while. */
    reach(n: number): Promise<void>;
}

export type CallHandler = (call: CallBody & { from: string }) => Promise<unknown>;

export interface AnswerOptions {
    aheadSeconds?: number;
    /** A call could not be answered, or calls can no longer be taken. */
    onError?: (error: unknown) => void;
}

function said(error: unknown): unknown {
    if (error instanceof Unreachable) return new Error(CUT_OFF);
    if (!(error instanceof JournalError)) return error;
    const message = { 503: NOT_CONNECTED, 504: NO_ANSWER, 429: BUSY }[error.status];
    return message ? new Error(message) : error;
}

/** Runs at most `limit` of these at once. The rest wait their turn. */
export function atOnce(limit: number) {
    let running = 0;
    const waiting: (() => void)[] = [];
    return async <T>(work: () => Promise<T>): Promise<T> => {
        if (running < limit) running++;
        else await new Promise<void>((turn) => waiting.push(turn));
        try {
            return await work();
        } finally {
            const next = waiting.shift();
            if (next) next(); else running--;
        }
    };
}

/** Asks device `to` to run `method`. Never sent twice: the caller decides whether to ask again. */
export async function askDevice(context: CallContext, to: string, method: string, args: unknown[], actor: CallBody['actor']): Promise<unknown> {
    const receiver = context.devices()[to];
    if (!receiver) throw new Error(NOT_CONNECTED);
    const header = {
        v: 1 as const, c: context.clinic, from: context.device, to,
        id: toBase64Url(globalThis.crypto.getRandomValues(new Uint8Array(16))),
        t: context.journal.now(), n: context.at()
    };
    const sent = await sealCall(header, { actor, method, args }, receiver, context.signingKey);
    if (sent.envelope.length > MAX_CALL_BYTES) throw new Error('That is too large to send to the clinic computer.');
    let sealed: Uint8Array;
    try {
        sealed = await context.journal.call(to, sent.envelope);
    } catch (error) {
        throw said(error);
    }
    const reply = await sent.openReply(sealed);
    // So that the screen shows what was done.
    await context.reach(reply.n);
    if (reply.error !== undefined) throw new Error(reply.error);
    return reply.ok;
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

/**
 * Takes each call once, and only while it is fresh. Times are judged by this
 * computer's own clock, not by the journal's word.
 */
class CallGuard {
    private readonly seen = new Map<string, number>();
    private readonly started = nowSeconds();

    constructor(private readonly aheadSeconds: number) { }

    /** Calls made after this cannot have been taken by an earlier run. */
    get from() { return this.started + this.aheadSeconds; }

    check({ id, t }: { id: string; t: number }): 'repeat' | 'clock' | 'early' | null {
        const now = nowSeconds();
        for (const [seen, made] of this.seen) if (made < now - OLDEST_SECONDS) this.seen.delete(seen);
        if (this.seen.has(id)) return 'repeat';
        if (t < now - OLDEST_SECONDS || t > now + this.aheadSeconds) return 'clock';
        // Perhaps taken before a restart, so it is not run again.
        if (t <= this.from) return 'early';
        this.seen.set(id, t);
        return null;
    }
}

async function answerOne(context: CallContext, guard: CallGuard, handle: CallHandler, envelope: Uint8Array) {
    const claimed = readCallHeader(envelope);
    if (claimed.c !== context.clinic || claimed.to !== context.device) return;
    // A device approved a moment ago is in a save this one may not hold yet.
    if (!context.devices()[claimed.from]) await context.reach(claimed.n);
    const sender = context.devices()[claimed.from];
    if (!sender) return;
    const publicKey = await globalThis.crypto.subtle.importKey('raw', signingKeyOf(sender), 'Ed25519', false, ['verify']);
    // Nothing is said to what cannot be trusted; its sender stops waiting.
    if (!await verifyCall(envelope, publicKey)) return;
    const { header, body, sealReply } = await openCall(envelope, context.boxKey, context.devices()[context.device]);

    const answer = async (result: Omit<CallReply, 'n'>) => {
        let sealed = await sealReply({ ...result, n: context.at() });
        if (sealed.length > MAX_REPLY_BYTES) sealed = await sealReply({ error: 'The answer is too large to send.', n: context.at() });
        await context.journal.reply(header.id, sealed);
    };
    const refused = guard.check(header);
    // A repeat gets no reply: it would take the place of the first call's.
    if (refused === 'repeat') return;
    if (refused) return answer({ error: refused === 'early' ? JUST_STARTED : WRONG_CLOCK });

    await context.reach(header.n);
    // It may have been removed by what was just caught up on.
    if (!context.devices()[header.from]) return;
    let result: Omit<CallReply, 'n'>;
    try {
        result = { ok: await handle({ ...body, from: header.from }) };
    } catch (error: any) {
        result = { error: error?.message ?? 'The clinic computer could not do this.' };
    }
    await answer(result);
}

const pause = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done);
});

/**
 * Takes calls until `signal` fires, reconnecting as needed. Throws what says
 * this device may no longer take part.
 */
export async function answerCalls(context: CallContext, handle: CallHandler, signal: AbortSignal, options: AnswerOptions = {}): Promise<void> {
    const guard = new CallGuard(options.aheadSeconds ?? AHEAD_SECONDS);
    const report = options.onError ?? ((error: unknown) => console.warn('[sealed] a call was not answered', error));
    // Not connected until a new call can be told from one an earlier run took.
    while (!signal.aborted && nowSeconds() <= guard.from) await pause(100, signal);
    let wait = 1000;
    while (!signal.aborted) {
        const stop = new AbortController();
        const close = () => stop.abort();
        signal.addEventListener('abort', close);
        let quiet = setTimeout(close, QUIET_MS);
        try {
            const response = await context.journal.calls(stop.signal);
            const reader = response.body!.getReader();
            const frames = new FrameReader();
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                clearTimeout(quiet);
                quiet = setTimeout(close, QUIET_MS);
                wait = 1000;
                // Side by side: a slow call does not hold up the next.
                for (const envelope of frames.push(value)) void answerOne(context, guard, handle, envelope).catch(report);
            }
        } catch (error) {
            if (error instanceof JournalError && error.status === 403) throw error;
        } finally {
            clearTimeout(quiet);
            signal.removeEventListener('abort', close);
        }
        if (!signal.aborted) await pause(wait, signal);
        wait = Math.min(wait * 2, 30_000);
    }
}
