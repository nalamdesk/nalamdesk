/**
 * Whether a change saved without internet still fits the records that others
 * have changed meanwhile. What fits goes in; anything that would write over
 * someone else's work takes the whole save back, for a person to look at.
 */
import type { BrowserDatabase, ChangeConflict, Resolution } from '../engine/database';

/** Says when a row last changed, not what it says: two changes of it are no quarrel. */
const TIMES: ReadonlySet<string> = new Set(['updated_at']);

export interface Refusal {
    /** The table whose row stood in the way, or empty. */
    table: string;
    reason: ChangeConflict['kind'];
}

/** Puts one save's changeset in. Null when it did. */
export function join(db: BrowserDatabase, changeset: Uint8Array): Refusal | null {
    let refusal: Refusal = { table: '', reason: 'reference' };
    const names = new Map<string, string[]>();
    const column = (table: string, index: number) => {
        let found = names.get(table);
        if (!found) names.set(table, found = (db.pragma(`table_info("${table.replace(/"/g, '""')}")`) as { name: string }[]).map((row) => row.name));
        return found[index];
    };

    const decide = (conflict: ChangeConflict): Resolution => {
        const { kind, table, op, columns } = conflict;
        // Both deleted it.
        if (kind === 'missing' && op === 'delete') return 'omit';
        if (kind === 'data' && op === 'update') {
            const quarrel = columns.some((one) => one.new !== undefined && !TIMES.has(column(table, one.index))
                && !same(one.current, one.old) && !same(one.current, one.new));
            if (!quarrel) return 'replace';
        }
        refusal = { table, reason: kind };
        return 'abort';
    };

    return db.apply(changeset, decide) ? null : refusal;
}

function same(a: unknown, b: unknown): boolean {
    if (a instanceof Uint8Array && b instanceof Uint8Array) return a.length === b.length && a.every((value, i) => value === b[i]);
    return a === b;
}
