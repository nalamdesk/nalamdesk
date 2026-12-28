/**
 * The database the records code runs on inside a browser: SQLite's official
 * WebAssembly build behind the same calls `better-sqlite3` offers on a server,
 * so `DatabaseService` runs on it unchanged. It also reports which pages each
 * save wrote, and can take a save back.
 */
import type { Sqlite3 } from './load-sqlite';
import { MemoryFile, PageChanges, PageFile } from './page-file';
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

/** Why one change of a set would not go in, as `apply` asks what to do about it. */
export interface ChangeConflict {
    kind: 'data' | 'missing' | 'taken' | 'constraint' | 'reference';
    table: string;
    op: 'insert' | 'update' | 'delete' | 'other';
    /** Column by column, where the change names one: before it, after it, and what is there now. */
    columns: { index: number; old?: unknown; new?: unknown; current?: unknown }[];
}

/** Keep what is there, write the change over it, or take back the whole set. */
export type Resolution = 'omit' | 'replace' | 'abort';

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
    /** The file itself, where it is not to be a copy in memory. */
    file?: PageFile;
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
        this.file = options.file ?? new MemoryFile(options.bytes);
        // A database copied from a server is marked for write-ahead logging,
        // which needs shared memory a browser does not have. A checkpointed
        // copy is complete without its log, so it may be marked back.
        const versions = new Uint8Array(2);
        if (this.file.size > 19) this.file.read(versions, 18);
        if (versions[0] === 2) this.file.write(new Uint8Array([1, 1]), 18);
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

    /** Lets SQL call `run`, which takes no arguments from JavaScript's side but those the SQL gives. */
    define(name: string, run: (...args: any[]) => number | string | null) {
        this.connection.createFunction(name, (_context: number, ...args: any[]) => run(...args), { arity: -1 });
    }

    private rewriting: ((sql: string) => string) | null = null;

    /** Changes each statement's text on its way in. */
    set rewrite(rewrite: (sql: string) => string) {
        this.rewriting = rewrite;
        // Those already compiled were not changed.
        for (const list of this.statements.values()) for (const statement of list) finalize(statement);
        this.statements.clear();
    }

    /** Runs `work`, and returns the rows it changed as a changeset. */
    async changedRows<T>(work: () => T | Promise<T>): Promise<{ value: T; changeset: Uint8Array }> {
        const { capi, wasm } = this.sqlite3;
        const session: number = this.withStack((pointer) => {
            const out = pointer();
            this.check(capi.sqlite3session_create(this.connection.pointer, 'main', out));
            return wasm.peekPtr(out);
        });
        try {
            this.check(capi.sqlite3session_attach(session, null));
            const value = await work();
            const changeset: Uint8Array = this.withStack((pointer) => {
                const size = wasm.pstack.alloc(4);
                const data = pointer();
                this.check(capi.sqlite3session_changeset(session, size, data));
                const from = Number(wasm.peekPtr(data));
                const bytes = wasm.heap8u().slice(from, from + wasm.peek32(size));
                capi.sqlite3_free(wasm.peekPtr(data));
                return bytes;
            });
            return { value, changeset };
        } finally {
            capi.sqlite3session_delete(session);
        }
    }

    /** Room on the engine's stack for a call's out-parameters; never held across an await. */
    private withStack<T>(work: (pointer: () => number) => T): T {
        const { wasm } = this.sqlite3;
        const stack = wasm.pstack.pointer;
        try {
            return work(() => wasm.pstack.allocPtr());
        } finally {
            wasm.pstack.restore(stack);
        }
    }

    /**
     * Puts a changeset in, all of it or none. `decide` is asked about each row
     * that does not fit. False when the set was taken back.
     */
    apply(changeset: Uint8Array, decide: (conflict: ChangeConflict) => Resolution): boolean {
        if (!changeset.length) return true;
        const { capi, wasm } = this.sqlite3;
        const kinds: Record<number, ChangeConflict['kind']> = {
            [capi.SQLITE_CHANGESET_DATA]: 'data', [capi.SQLITE_CHANGESET_NOTFOUND]: 'missing',
            [capi.SQLITE_CHANGESET_CONFLICT]: 'taken', [capi.SQLITE_CHANGESET_CONSTRAINT]: 'constraint',
            [capi.SQLITE_CHANGESET_FOREIGN_KEY]: 'reference'
        };
        const actions: Record<Resolution, number> = {
            omit: capi.SQLITE_CHANGESET_OMIT, replace: capi.SQLITE_CHANGESET_REPLACE, abort: capi.SQLITE_CHANGESET_ABORT
        };
        const data = wasm.allocFromTypedArray(changeset);
        try {
            const code = capi.sqlite3changeset_apply(this.connection.pointer, changeset.length, data, 0,
                (_context: number, conflict: number, iterator: number) => {
                    try {
                        return actions[decide(this.describe(kinds[conflict], iterator))];
                    } catch {
                        return capi.SQLITE_CHANGESET_ABORT;
                    }
                }, 0);
            if (code === capi.SQLITE_ABORT) return false;
            this.check(code);
            return true;
        } finally {
            wasm.dealloc(data);
        }
    }

    private describe(kind: ChangeConflict['kind'], iterator: number): ChangeConflict {
        const { capi, wasm } = this.sqlite3;
        // At the foreign key check there is no one row to look at.
        if (kind === 'reference') return { kind, table: '', op: 'other', columns: [] };
        const stack = wasm.pstack.pointer;
        try {
            const table = wasm.pstack.allocPtr();
            const count = wasm.pstack.alloc(4);
            const code = wasm.pstack.alloc(4);
            const indirect = wasm.pstack.alloc(4);
            this.check(capi.sqlite3changeset_op(iterator, table, count, code, indirect));
            const op = wasm.peek32(code) === capi.SQLITE_INSERT ? 'insert'
                : wasm.peek32(code) === capi.SQLITE_UPDATE ? 'update' : 'delete';
            const value = (read: (i: number, index: number, out: number) => number, index: number) => {
                const out = wasm.pstack.allocPtr();
                wasm.pokePtr(out, 0);
                if (read(iterator, index, out)) return undefined;
                const pointer = wasm.peekPtr(out);
                return pointer ? plain(capi.sqlite3_value_to_js(pointer)) : undefined;
            };
            const columns = [];
            for (let index = 0; index < wasm.peek32(count); index++) {
                columns.push({
                    index,
                    old: op === 'insert' ? undefined : value(capi.sqlite3changeset_old, index),
                    new: op === 'delete' ? undefined : value(capi.sqlite3changeset_new, index),
                    current: kind === 'data' || kind === 'taken' ? value(capi.sqlite3changeset_conflict, index) : undefined
                });
            }
            return { kind, table: wasm.cstrToJs(wasm.peekPtr(table)), op, columns };
        } finally {
            wasm.pstack.restore(stack);
        }
    }

    private check(code: number) {
        if (code) throw new SqliteError(this.sqlite3.capi.sqlite3_errmsg(this.connection.pointer), this.sqlite3.capi.sqlite3_js_rc_str(code) ?? 'SQLITE_ERROR');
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
        return spare ?? this.translating(() => this.connection.prepare(this.rewriting ? this.rewriting(sql) : sql));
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
