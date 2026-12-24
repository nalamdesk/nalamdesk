// Test-only: a better-sqlite3-shaped database on Node's built-in SQLite,
// so specs run the real migrations and queries without the native module.
const { DatabaseSync } = require('node:sqlite');

/** Minimal better-sqlite3-compatible adapter backed by Node's real SQLite engine. */
export class TestDatabase {
    private readonly sqlite: any;
    readonly name: string;

    /** In memory by default; pass a file path to share one database between connections. */
    constructor(filename = ':memory:') {
        this.name = filename;
        this.sqlite = new DatabaseSync(filename, filename === ':memory:' ? {} : { timeout: 5000 });
    }

    exec(sql: string) { return this.sqlite.exec(sql); }
    prepare(sql: string) { return this.sqlite.prepare(sql); }
    close() { return this.sqlite.close(); }
    pragma(sql: string, options?: { simple?: boolean }) {
        // The browser engine brings its own, the one the product would use.
        if (this.sqlite.pragma) return this.sqlite.pragma(sql, options);
        const assignment = sql.match(/^user_version\s*=\s*(\d+)$/);
        if (assignment) {
            this.sqlite.exec(`PRAGMA user_version = ${assignment[1]}`);
            return;
        }
        const row = this.sqlite.prepare(`PRAGMA ${sql}`).get() as any;
        return options?.simple ? row?.user_version : row;
    }
    transaction<T extends (...args: any[]) => any>(operation: T): T & { immediate: T } {
        if (this.sqlite.transaction) return this.sqlite.transaction(operation);
        const run = ((...args: any[]) => {
            // Inside another transaction it nests, as better-sqlite3 does.
            const nested = this.sqlite.isTransaction;
            this.sqlite.exec(nested ? 'SAVEPOINT nested' : 'BEGIN IMMEDIATE');
            try {
                const value = operation(...args);
                this.sqlite.exec(nested ? 'RELEASE nested' : 'COMMIT');
                return value;
            } catch (error) {
                this.sqlite.exec(nested ? 'ROLLBACK TO nested; RELEASE nested' : 'ROLLBACK');
                throw error;
            }
        }) as T & { immediate: T };
        run.immediate = run;
        return run;
    }
}
