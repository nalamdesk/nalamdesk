/**
 * Record ids in a clinic whose devices can save without internet. Ids come
 * from counters kept in the records: the shared one while a device can reach
 * the service, and a block that the device reserved beforehand while it cannot,
 * so that no two devices give two records the same id.
 */
import type { BrowserDatabase } from '../engine/database';

/** How many ids of a table a device keeps to itself; other tables take `BLOCK`. */
const BLOCK = 500;
const BLOCKS: Readonly<Record<string, number>> = { patients: 100, audit_logs: 5000 };
const sizeOf = (table: string) => BLOCKS[table] ?? BLOCK;

export const USED_UP = 'This device has used all the numbers it reserved. Connect to the internet to save.';

const TABLES = `
    CREATE TABLE IF NOT EXISTS sealed_sequence (table_name TEXT PRIMARY KEY, last INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS sealed_block (device TEXT NOT NULL, table_name TEXT NOT NULL,
        next INTEGER NOT NULL, last INTEGER NOT NULL, PRIMARY KEY (device, table_name));
    CREATE TABLE IF NOT EXISTS sealed_series (device TEXT PRIMARY KEY, number INTEGER NOT NULL UNIQUE);
    -- Saves made without internet that did not fit when they came to be joined.
    CREATE TABLE IF NOT EXISTS sealed_review (id INTEGER PRIMARY KEY, saved_at TEXT NOT NULL, device TEXT NOT NULL,
        user_id INTEGER, method TEXT, details TEXT, table_name TEXT, reason TEXT NOT NULL, done_by INTEGER);
`;

const INSERT = /^(\s*INSERT(?:\s+OR\s+[A-Z]+)?\s+INTO\s+)(\w+)(\s*\()([^)]*)(\)\s*VALUES\s*\()/i;

export class Ids {
    private readonly counted: ReadonlySet<string>;
    /** While a save runs: the next id of each table, and the last one it may take. */
    private counters: Map<string, { next: number; last: number; used: boolean }> | null = null;

    constructor(private readonly db: BrowserDatabase, private readonly device: string) {
        this.counted = new Set((db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND sql LIKE '%AUTOINCREMENT%'`)
            .all() as { name: string }[]).map((row) => row.name));
        // Outside `run` this gives null, and SQLite numbers the row as it always has.
        db.define('next_id', (table: string) => {
            if (!this.counters) return null;
            const counter = this.counters.get(table);
            if (!counter) return null;
            if (counter.next > counter.last) throw new Error(USED_UP);
            counter.used = true;
            return counter.next++;
        });
        db.rewrite = (sql) => sql.replace(INSERT, (all, head, table, open, columns, values) =>
            this.counted.has(table) && !/(^|,)\s*id\s*(,|$)/i.test(columns)
                ? `${head}${table}${open}id, ${columns}${values}next_id('${table}'), ` : all);
    }

    private ready(): boolean {
        return !!this.db.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'sealed_series'`).get();
    }

    /** This device's number, once it has reserved. */
    number(): number | null {
        if (!this.ready()) return null;
        const row = this.db.prepare('SELECT number FROM sealed_series WHERE device = ?').get(this.device) as any;
        return row ? Number(row.number) : null;
    }

    private block(table: string) {
        return this.db.prepare('SELECT next, last FROM sealed_block WHERE device = ? AND table_name = ?')
            .get(this.device, table) as { next: number; last: number } | undefined;
    }

    private running(table: string): boolean {
        const block = this.block(table);
        return !block || block.last - block.next + 1 < sizeOf(table) / 2;
    }

    /** True when `reserve` has something to do. */
    due(): boolean {
        return this.number() === null || [...this.counted].some((table) => this.running(table));
    }

    /** Keeps ids aside for this device. Part of a save made with the service. */
    reserve(): void {
        this.db.exec(TABLES);
        this.db.transaction(() => {
            if (this.number() === null) {
                this.db.prepare('INSERT INTO sealed_series (device, number) SELECT ?, COALESCE(MAX(number), 0) + 1 FROM sealed_series')
                    .run(this.device);
            }
            for (const table of this.counted) {
                const known = this.db.prepare('SELECT last FROM sealed_sequence WHERE table_name = ?').get(table) as any;
                const issued = known ? Number(known.last) : Math.max(
                    Number((this.db.prepare('SELECT seq FROM sqlite_sequence WHERE name = ?').get(table) as any)?.seq ?? 0),
                    Number((this.db.prepare(`SELECT COALESCE(MAX(id), 0) AS top FROM "${table.replace(/"/g, '""')}"`).get() as any).top));
                let taken = issued;
                if (this.running(table)) {
                    taken = issued + sizeOf(table);
                    this.db.prepare('INSERT OR REPLACE INTO sealed_block (device, table_name, next, last) VALUES (?, ?, ?, ?)')
                        .run(this.device, table, issued + 1, taken);
                }
                this.db.prepare('INSERT OR REPLACE INTO sealed_sequence (table_name, last) VALUES (?, ?)').run(table, taken);
            }
        })();
    }

    /** Runs one save, numbering its new rows from the shared counters, or apart from this device's blocks. */
    async run<T>(apart: boolean, work: () => T | Promise<T>): Promise<T> {
        if (!this.ready()) {
            if (apart) throw new Error(USED_UP);
            return work();
        }
        const rows = (apart
            ? this.db.prepare('SELECT table_name, next, last FROM sealed_block WHERE device = ?').all(this.device)
            : this.db.prepare('SELECT table_name, last + 1 AS next, 9007199254740991 AS last FROM sealed_sequence').all()) as any[];
        const counters = new Map(rows.map((row) => [String(row.table_name), { next: Number(row.next), last: Number(row.last), used: false }]));
        // Apart, a table without a block has none to give.
        if (apart) for (const table of this.counted) if (!counters.has(table)) counters.set(table, { next: 1, last: 0, used: false });
        this.counters = counters;
        try {
            return await work();
        } finally {
            this.counters = null;
            // Even after a failure: a method may keep rows it wrote before it threw.
            for (const [table, counter] of counters) {
                if (!counter.used) continue;
                if (apart) {
                    this.db.prepare('UPDATE sealed_block SET next = ? WHERE device = ? AND table_name = ?').run(counter.next, this.device, table);
                } else {
                    this.db.prepare('UPDATE sealed_sequence SET last = ? WHERE table_name = ?').run(counter.next - 1, table);
                }
            }
        }
    }
}
