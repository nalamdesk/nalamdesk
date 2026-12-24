/**
 * `node:async_hooks` for the worker. The device runs one call at a time, so a
 * plain variable holds the context just as well.
 */
export class AsyncLocalStorage<T> {
    private store: T | undefined;

    run<R>(store: T, operation: () => R): R {
        const before = this.store;
        this.store = store;
        let result: any;
        try {
            result = operation();
        } catch (error) {
            this.store = before;
            throw error;
        }
        if (typeof result?.then === 'function') return result.finally(() => { this.store = before; });
        this.store = before;
        return result;
    }

    getStore(): T | undefined {
        return this.store;
    }
}
