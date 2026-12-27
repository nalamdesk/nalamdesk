/**
 * The calls waiting between a clinic's devices and its clinic computer. They
 * are held in memory only, for as long as the caller waits: nothing of a call
 * or its reply is written anywhere.
 */
import { CALL_WAIT_MS, CallHeader, CALLS_AT_ONCE } from '../../shared/sealed/calls';
import { Refused } from './refused';

const PER_CLINIC = 16;

/** A device's open stream of calls for it. */
export interface CallStream {
    send(envelope: Uint8Array): void;
    end(): void;
}

interface Waiting {
    from: string;
    to: string;
    envelope: Uint8Array;
    settle(outcome: Uint8Array | Refused): void;
}

const notConnected = () => new Refused('The clinic computer is not connected', 503);

export class Calls {
    private readonly streams = new Map<string, CallStream>();
    private readonly waiting = new Map<string, Waiting>();

    constructor(private readonly waitMs = CALL_WAIT_MS) { }

    /** `device` takes its calls from `stream`, until the returned function is called. */
    take(device: string, stream: CallStream): () => void {
        this.streams.get(device)?.end();
        this.streams.set(device, stream);
        // What the last stream may not have carried. The device takes each call once.
        for (const call of this.waiting.values()) {
            if (call.to === device) stream.send(call.envelope);
        }
        return () => { if (this.streams.get(device) === stream) this.streams.delete(device); };
    }

    /** Hands a call on and resolves with its reply. `left` fires if the caller stops waiting. */
    place({ id, from, to }: CallHeader, envelope: Uint8Array, left: AbortSignal): Promise<Uint8Array> {
        if (left.aborted) throw new Refused('The caller stopped waiting', 408);
        const stream = this.streams.get(to);
        if (!stream) throw notConnected();
        if (this.waiting.has(id)) throw new Refused('That call is already waiting', 409);
        const own = [...this.waiting.values()].filter((call) => call.from === from).length;
        if (own >= CALLS_AT_ONCE || this.waiting.size >= PER_CLINIC) throw new Refused('Too many calls are waiting', 429);
        return new Promise((resolve, reject) => {
            const call: Waiting = {
                from, to, envelope,
                settle: (outcome) => {
                    if (this.waiting.get(id) !== call) return;
                    this.waiting.delete(id);
                    clearTimeout(timer);
                    if (outcome instanceof Refused) reject(outcome);
                    else resolve(outcome);
                }
            };
            const timer = setTimeout(() => call.settle(new Refused('No reply in time', 504)), this.waitMs);
            timer.unref?.();
            this.waiting.set(id, call);
            left.addEventListener('abort', () => call.settle(new Refused('The caller stopped waiting', 408)), { once: true });
            stream.send(envelope);
        });
    }

    /** Only the device a call was sent to may answer it. */
    answer(device: string, id: string, reply: Uint8Array) {
        const call = this.waiting.get(id);
        if (!call || call.to !== device) throw new Refused('No such call is waiting', 404);
        call.settle(reply);
    }

    /** The device was removed from the organisation. */
    drop(device: string) {
        this.streams.get(device)?.end();
        this.streams.delete(device);
        for (const call of this.waiting.values()) {
            if (call.from === device) call.settle(new Refused('This device was removed from the organisation', 403));
            else if (call.to === device) call.settle(notConnected());
        }
    }
}
