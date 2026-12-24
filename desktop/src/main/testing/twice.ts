// Test-only: database work done the way a sealed save can do it. The work
// runs, is rolled back as if another device had saved first, and runs again.
import { afterEach, beforeEach, describe } from 'vitest';
import { serverUnit, type Unit } from '../services/unit';

/** Notes the state now, and returns what puts it back. */
export type Snapshot = () => () => void;

export function sqliteSnapshot(db: { exec(sql: string): unknown }): Snapshot {
    return () => {
        db.exec('SAVEPOINT twice');
        return () => {
            db.exec('ROLLBACK TO twice');
            db.exec('RELEASE twice');
        };
    };
}

export function twice<T>(snapshot: Snapshot, work: () => T): T {
    const restore = snapshot();
    try {
        work();
    } finally {
        restore();
    }
    return work();
}

export type UnitKind = 'server' | 'twice';

let kind: UnitKind = 'server';

/** The kind of unit the suite that is running was declared with. */
export const unitKind = (): UnitKind => kind;

/** A `describe` that runs its suite once with each kind of unit. */
export function describeUnits(name: string, suite: () => void): void {
    describe.each<UnitKind>(['server', 'twice'])(`${name} (%s units)`, (each) => {
        beforeEach(() => { kind = each; });
        afterEach(() => { kind = 'server'; });
        suite();
    });
}

/**
 * The current kind of unit over `snapshot`, with a check for fake senders:
 * nothing may be sent while a unit's work runs.
 */
export function testUnit(snapshot: Snapshot): { unit: Unit; assertOutsideUnit: () => void } {
    const each = unitKind();
    let inside = false;
    const marked = <T>(work: () => T) => () => {
        inside = true;
        try {
            return work();
        } finally {
            inside = false;
        }
    };
    return {
        unit: each === 'server' ? (work) => serverUnit(marked(work)) : async (work) => twice(snapshot, marked(work)),
        assertOutsideUnit: () => {
            if (inside) throw new Error('A request was sent inside a unit of database work.');
        }
    };
}
