/**
 * What to do when the browser's WebAssembly stops part way (seen once in
 * WebKit, while a new clinic's database was being made). Its memory is not to
 * be trusted afterwards, so the worker takes nothing more: a new one starts
 * clean.
 */

export const STOPPED = 'This browser stopped part way through. Reload the page and try again.';

/** A request that hit a trap, or came after one. */
export class Trapped extends Error {
    constructor() {
        super(STOPPED);
        this.name = 'Trapped';
    }
}

/** `run`, except that after a trap it refuses everything. */
export function stopOnTrap<R>(run: (request: R) => unknown) {
    let stopped = false;
    return async (request: R): Promise<unknown> => {
        if (stopped) throw new Trapped();
        try {
            return await run(request);
        } catch (error) {
            if (!(error instanceof WebAssembly.RuntimeError)) throw error;
            stopped = true;
            console.error('[sealed] the engine trapped', error);
            throw new Trapped();
        }
    };
}
