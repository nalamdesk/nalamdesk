/** The page's side of the records worker. */
import type { Operations, Reply } from './protocol';

export class RecordsClient {
    private readonly worker: Worker;
    private readonly waiting = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
    private last = 0;
    onChange: (n: number) => void = () => undefined;
    onAlarm: (message: string) => void = () => undefined;

    constructor(workerUrl: string) {
        this.worker = new Worker(workerUrl, { type: 'module' });
        this.worker.onmessage = ({ data }: MessageEvent<Reply>) => {
            if ('event' in data) {
                if (data.event === 'changed') this.onChange(data.n);
                else this.onAlarm(data.message);
                return;
            }
            const call = this.waiting.get(data.id);
            this.waiting.delete(data.id);
            if ('error' in data) call?.reject(new Error(data.error));
            else call?.resolve(data.value);
        };
        this.worker.onerror = (event) => this.fail(new Error(event.message || 'The records worker stopped'));
    }

    request<K extends keyof Operations>(op: K, arg: Operations[K]['arg']): Promise<Operations[K]['result']> {
        return new Promise((resolve, reject) => {
            const id = ++this.last;
            this.waiting.set(id, { resolve, reject });
            this.worker.postMessage({ id, op, arg });
        });
    }

    private fail(error: Error) {
        for (const call of this.waiting.values()) call.reject(error);
        this.waiting.clear();
    }
}
