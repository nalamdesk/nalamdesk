/** `electron-log` for the worker, which has only the browser's console. */
export default {
    info: (...args: unknown[]) => console.info(...args),
    warn: (...args: unknown[]) => console.warn(...args),
    error: (...args: unknown[]) => console.error(...args),
    debug: () => undefined
};
