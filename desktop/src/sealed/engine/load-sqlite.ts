import sqlite3InitModule from '@sqlite.org/sqlite-wasm';

/** SQLite's WebAssembly build. The package's types cover only part of it. */
export type Sqlite3 = any;

/** `wasmUrl` is where a browser fetches sqlite3.wasm; Node finds it itself. */
export async function loadSqlite(wasmUrl?: string): Promise<Sqlite3> {
    const init = sqlite3InitModule as unknown as (options: Record<string, unknown>) => Promise<Sqlite3>;
    return init({
        print: () => undefined,
        printErr: (message: string) => console.warn('[sqlite]', message),
        ...(wasmUrl ? { locateFile: () => wasmUrl } : {})
    });
}
