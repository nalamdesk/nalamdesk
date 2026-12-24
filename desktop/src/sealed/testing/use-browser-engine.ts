/**
 * Test setup that runs the existing database tests on the browser's engine
 * (`npm run test:browser-engine`, vitest.config.browser-engine.js). Every in-memory database a spec opens is a
 * `BrowserDatabase`. Specs that share a database file between connections keep
 * Node's engine: a browser holds its one database in memory.
 */
import { syncBuiltinESMExports } from 'node:module';
import { BrowserDatabase } from '../engine/database';
import { loadSqlite } from '../engine/load-sqlite';

const nodeSqlite = require('node:sqlite');
const patched = Symbol.for('nalamdesk.browser-engine');

if (!nodeSqlite[patched]) {
    const sqlite3 = await loadSqlite();
    const Native = nodeSqlite.DatabaseSync;

    // A function rather than a subclass: `new` hands back whichever it returns.
    nodeSqlite.DatabaseSync = function (filename: string, ...rest: unknown[]) {
        return filename === ':memory:' ? new BrowserDatabase(sqlite3) : new Native(filename, ...rest);
    };
    nodeSqlite[patched] = true;
    syncBuiltinESMExports();
}
