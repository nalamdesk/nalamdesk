/** The page's side of the records worker. */
import type { Operations, Reply } from './protocol';

/**
 * Making a clinic sends the service nothing until the database work is done, so
 * after a trap it can be run again, once, in a new worker.
 */
const RUNS_AGAIN: ReadonlySet<keyof Operations> = new Set<keyof Operations>(['start', 'restore']);

class Trapped extends Error { }

export class RecordsClient {
    private worker: Worker;
    private readonly waiting = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
    private last = 0;
    onChange: (n: number) => void = () => undefined;
    onAlarm: (message: string) => void = () => undefined;
    /** The first copy of the records on its way to this device. */
    onDownload: (progress: { done: number; of: number; waiting: boolean }) => void = () => undefined;
    onApart: (apart: { cutOff: boolean; saves: number }) => void = () => undefined;

    constructor(private readonly workerUrl: string) {
        this.worker = this.spawn();
    }

    async request<K extends keyof Operations>(op: K, arg: Operations[K]['arg']): Promise<Operations[K]['result']> {
        try {
            return await this.post(op, arg);
        } catch (error) {
            if (!(error instanceof Trapped) || !RUNS_AGAIN.has(op)) throw error;
            this.worker.terminate();
            this.fail(new Error(error.message));
            this.worker = this.spawn();
            return this.post(op, arg);
        }
    }

    private post<K extends keyof Operations>(op: K, arg: Operations[K]['arg']): Promise<Operations[K]['result']> {
        return new Promise((resolve, reject) => {
            const id = ++this.last;
            this.waiting.set(id, { resolve, reject });
            this.worker.postMessage({ id, op, arg });
        });
    }

    private spawn(): Worker {
        const worker = new Worker(this.workerUrl, { type: 'module' });
        worker.onmessage = ({ data }: MessageEvent<Reply>) => {
            if ('event' in data) {
                if (data.event === 'changed') this.onChange(data.n);
                else if (data.event === 'apart') this.onApart(data);
                else if (data.event === 'download') this.onDownload(data);
                else this.onAlarm(data.message);
                return;
            }
            const call = this.waiting.get(data.id);
            this.waiting.delete(data.id);
            if ('error' in data) call?.reject(data.trapped ? new Trapped(data.error) : new Error(data.error));
            else call?.resolve(data.value);
        };
        worker.onerror = (event) => this.fail(new Error(event.message || 'The records worker stopped'));
        return worker;
    }

    private fail(error: Error) {
        for (const call of this.waiting.values()) call.reject(error);
        this.waiting.clear();
    }
}
