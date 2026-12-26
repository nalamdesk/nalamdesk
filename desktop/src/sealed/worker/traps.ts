/**
 * What to do when the browser's WebAssembly stops part way (seen once in
 * WebKit, while a new clinic's database was being made). Its memory is not to
 * be trusted afterwards.
 */
import type { Operations } from './protocol';

export const STOPPED = 'This browser stopped part way through. Reload the page and try again.';

/** Nothing goes to the service until the database work is done, so these can run again. */
const RUNS_AGAIN: ReadonlySet<keyof Operations> = new Set<keyof Operations>(['start', 'restore']);

const trapped = (error: unknown) => error instanceof WebAssembly.RuntimeError;

/** `run`, except that after a trap it refuses everything until the page is reloaded. */
export function stopOnTrap<R extends { op: keyof Operations }>(run: (request: R) => unknown) {
    let stopped = false;
    return async (request: R): Promise<unknown> => {
        if (stopped) throw new Error(STOPPED);
        for (let attempt = 1; ; attempt++) {
            try {
                return await run(request);
            } catch (error) {
                if (!trapped(error)) throw error;
                console.error('[sealed] the engine trapped', error);
                // Each of these loads a new engine of its own.
                if (attempt === 1 && RUNS_AGAIN.has(request.op)) continue;
                stopped = true;
                throw new Error(STOPPED);
            }
        }
    };
}
