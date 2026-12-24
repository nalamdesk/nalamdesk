/**
 * The database the records code runs on inside a browser: SQLite's official
 * WebAssembly build behind the same calls `better-sqlite3` offers on a server,
 * so `DatabaseService` runs on it unchanged. It also reports which pages each
 * save wrote, and can take a save back.
 */
import type { Sqlite3 } from './load-sqlite';
import { PageChanges, PageFile } from './page-file';
import { FileTable, installPageVfs, VFS_NAME } from './vfs';

/** Errors carry the same `code` and `message` as better-sqlite3's. */
export class SqliteError extends Error {
    constructor(message: string, readonly code: string) {
        super(message);
        this.name = 'SqliteError';
    }
}

export interface RunResult {
    changes: number;
    lastInsertRowid: number;
}

const STATEMENT_CACHE = 400;

type Row = Record<string, any>;

const plain = (value: any) => typeof value === 'bigint' ? Number(value) : value;

function isNamedValues(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Uint8Array);
}

export class Statement {
    constructor(private readonly db: BrowserDatabase, private readonly sql: string) { }

    run(...params: unknown[]): RunResult {
        return this.db.execute(this.sql, params, (statement, sqlite3, pointer) => {
            const before = sqlite3.capi.sqlite3_total_changes(pointer);
            while (statement.step()) { /* rows of a RETURNING clause are not wanted */ }
            return {
                changes: sqlite3.capi.sqlite3_total_changes(pointer) === before ? 0 : sqlite3.capi.sqlite3_changes(pointer),
                lastInsertRowid: Number(sqlite3.capi.sqlite3_last_insert_rowid(pointer))
            };
        });
    }

    get(...params: unknown[]): any {
        return this.db.execute(this.sql, params, (statement) => statement.step() ? readRow(statement) : undefined);
    }

    all(...params: unknown[]): any[] {
        return this.db.execute(this.sql, params, (statement) => {
            const rows: Row[] = [];
            while (statement.step()) rows.push(readRow(statement));
            return rows;
        });
    }

    iterate(...params: unknown[]): IterableIterator<any> {
        return this.all(...params)[Symbol.iterator]();
    }
}

function readRow(statement: any): Row {
    const row: Row = {};
    const names: string[] = statement.getColumnNames();
    for (let i = 0; i < names.length; i++) row[names[i]] = plain(statement.get(i));
    return row;
}

export interface BrowserDatabaseOptions {
    /** An existing database, for example a snapshot. Copied. */
    bytes?: Uint8Array;
    cacheMb?: number;
}

let opened = 0;

export class BrowserDatabase {
    /** What better-sqlite3 calls a database with no file of its own. */
    readonly name = ':memory:';
    readonly file: PageFile;
    private readonly files: FileTable;
    private readonly path: string;
    private readonly connection: any;
    private readonly statements = new Map<string, any[]>();
    private savepoints = 0;

    constructor(private readonly sqlite3: Sqlite3, options: BrowserDatabaseOptions = {}) {
        this.files = installPageVfs(sqlite3);
        this.path = `/records-${++opened}.db`;
        this.file = new PageFile(options.bytes);
        // A database copied from a server is marked for write-ahead logging,
        // which needs shared memory a browser does not have. A checkpointed
        // copy is complete without its log, so it may be marked back.
        const header = this.file.bytes();
        if (header.length > 19 && header[18] === 2) header.fill(1, 18, 20);
        this.files.set(this.path, this.file);
        this.connection = new sqlite3.oo1.DB({ filename: this.path, flags: 'c', vfs: VFS_NAME });
        this.exec(`PRAGMA journal_mode = MEMORY; PRAGMA synchronous = OFF; PRAGMA temp_store = MEMORY;
            PRAGMA secure_delete = ON;
            PRAGMA cache_size = -${Math.round((options.cacheMb ?? 32) * 1024)}; PRAGMA foreign_keys = ON;`);
    }

    prepare(sql: string): Statement {
        // Compiled now, so that a bad statement fails here as in better-sqlite3.
        this.release(sql, this.take(sql));
        return new Statement(this, sql);
    }

    exec(sql: string): this {
        this.translating(() => this.connection.exec(sql));
        return this;
    }

    pragma(text: string, options?: { simple?: boolean }): any {
        const rows: Row[] = this.translating(() =>
            this.connection.exec({ sql: `PRAGMA ${text}`, rowMode: 'object', returnValue: 'resultRows' }));
        for (const row of rows) for (const key of Object.keys(row)) row[key] = plain(row[key]);
        if (!options?.simple) return rows;
        return rows.length ? Object.values(rows[0])[0] : undefined;
    }

    get inTransaction(): boolean {
        return !this.sqlite3.capi.sqlite3_get_autocommit(this.connection.pointer);
    }

    transaction<T extends (...args: any[]) => any>(operation: T): T & { deferred: T; immediate: T; exclusive: T } {
        const wrap = (mode: string) => ((...args: any[]) => {
            const savepoint = this.inTransaction ? `nested_${++this.savepoints}` : null;
            this.exec(savepoint ? `SAVEPOINT ${savepoint}` : `BEGIN ${mode}`);
            try {
                const result = operation(...args);
                if (typeof result?.then === 'function') throw new TypeError('Transaction function cannot return a promise');
                this.exec(savepoint ? `RELEASE ${savepoint}` : 'COMMIT');
                return result;
            } catch (error) {
                // Some errors make SQLite end the transaction by itself.
                if (this.inTransaction) this.exec(savepoint ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : 'ROLLBACK');
                throw error;
            }
        }) as T;
        const run = wrap('DEFERRED') as T & { deferred: T; immediate: T; exclusive: T };
        run.deferred = run;
        run.immediate = wrap('IMMEDIATE');
        run.exclusive = wrap('EXCLUSIVE');
        return run;
    }

    /** Starts recording what the next save writes. */
    record() {
        this.file.record();
    }

    /** What was written since `record`, or null when nothing was. */
    takeChanges(): PageChanges | null {
        if (this.inTransaction) {
            // The file does not yet hold what an open transaction wrote.
            this.exec('ROLLBACK');
            const abandoned = this.file.takeChanges();
            if (abandoned) this.undo(abandoned);
            throw new Error('A save left a transaction open, so nothing of it was kept');
        }
        return this.file.takeChanges();
    }

    /** Takes a recorded save back, for example when it could not be stored. */
    undo(changes: PageChanges) {
        this.file.undo(changes);
        this.reload();
    }

    /** Call after the file changes underneath SQLite, so that it reads it again. */
    reload() {
        const { capi } = this.sqlite3;
        const code = capi.sqlite3_file_control(this.connection.pointer, 'main', capi.SQLITE_FCNTL_RESET_CACHE, 0);
        if (code) throw new SqliteError('Could not reload the database', capi.sqlite3_js_rc_str(code));
    }

    close() {
        for (const list of this.statements.values()) for (const statement of list) finalize(statement);
        this.statements.clear();
        this.connection.close();
        this.files.delete(this.path);
    }

    /** Runs one statement. Used by `Statement`. */
    execute<T>(sql: string, params: unknown[], use: (statement: any, sqlite3: Sqlite3, pointer: number) => T): T {
        const statement = this.take(sql);
        try {
            this.bind(statement, params);
            return this.translating(() => use(statement, this.sqlite3, this.connection.pointer));
        } finally {
            // After a failed step, reset reports the same error again.
            try { statement.reset(true); } catch { /* already thrown above */ }
            this.release(sql, statement);
        }
    }

    private bind(statement: any, params: unknown[]) {
        const { capi } = this.sqlite3;
        const named: Record<string, unknown> = {};
        const positional: unknown[] = [];
        for (const param of params) {
            if (Array.isArray(param)) positional.push(...param);
            else if (isNamedValues(param)) Object.assign(named, param);
            else positional.push(param);
        }
        let next = 0;
        for (let i = 1; i <= statement.parameterCount; i++) {
            const name: string | null = capi.sqlite3_bind_parameter_name(statement.pointer, i);
            let value: unknown;
            if (name && !name.startsWith('?')) {
                const key = name.slice(1);
                if (!(key in named)) throw new RangeError(`Missing named parameter "${key}"`);
                value = named[key];
            } else {
                if (next >= positional.length) throw new RangeError('Too few parameter values were provided');
                value = positional[next++];
            }
            this.bindValue(statement, i, value);
        }
        if (next < positional.length) throw new RangeError('Too many parameter values were provided');
    }

    private bindValue(statement: any, index: number, value: unknown) {
        if (value === null || value === undefined) statement.bind(index, null);
        // better-sqlite3 passes every number as a double.
        else if (typeof value === 'number') this.sqlite3.capi.sqlite3_bind_double(statement.pointer, index, value);
        else if (typeof value === 'string' || typeof value === 'bigint' || value instanceof Uint8Array) statement.bind(index, value);
        else throw new TypeError('SQLite3 can only bind numbers, strings, bigints, buffers, and null');
    }

    private take(sql: string): any {
        const spare = this.statements.get(sql)?.pop();
        return spare ?? this.translating(() => this.connection.prepare(sql));
    }

    private release(sql: string, statement: any) {
        const list = this.statements.get(sql) ?? [];
        list.push(statement);
        // Re-inserted, so that the first key is the longest unused.
        this.statements.delete(sql);
        this.statements.set(sql, list);
        if (this.statements.size <= STATEMENT_CACHE) return;
        const [oldest, unused] = this.statements.entries().next().value!;
        this.statements.delete(oldest);
        for (const old of unused) finalize(old);
    }

    private translating<T>(work: () => T): T {
        try {
            return work();
        } catch (error: any) {
            if (error?.name !== 'SQLite3Error') throw error;
            const { capi } = this.sqlite3;
            const pointer = this.connection.pointer;
            const code = capi.sqlite3_extended_errcode(pointer);
            throw new SqliteError(code ? capi.sqlite3_errmsg(pointer) : error.message,
                capi.sqlite3_js_rc_str(code || error.resultCode) ?? 'SQLITE_ERROR');
        }
    }
}

function finalize(statement: any) {
    try { statement.finalize(); } catch { /* a failed statement reports its error again here */ }
}
