/**
 * At most `max` tasks run at once; the rest wait their turn in order.
 * A task that throws still frees its slot.
 */
export class ConcurrencyLimit {
    private active = 0;
    private readonly waiting: Array<() => void> = [];

    constructor(readonly max: number) {
        if (!Number.isInteger(max) || max < 1) throw new Error('ConcurrencyLimit needs a max of at least 1.');
    }

    /** Tasks running now. */
    get running(): number {
        return this.active;
    }

    /** Tasks waiting for a slot. */
    get queued(): number {
        return this.waiting.length;
    }

    async run<T>(task: () => Promise<T>): Promise<T> {
        if (this.active >= this.max) {
            await new Promise<void>((resolve) => this.waiting.push(resolve));
        } else {
            this.active++;
        }
        try {
            return await task();
        } finally {
            const next = this.waiting.shift();
            // The slot passes straight to the next task, so `active` stays put.
            if (next) next();
            else this.active--;
        }
    }
}
