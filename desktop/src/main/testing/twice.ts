// Test-only: database work done the way a sealed save can do it. The work
// runs, is rolled back as if another device had saved first, and runs again.
export function twice<T>(db: { exec(sql: string): unknown }, work: () => T): T {
    db.exec('SAVEPOINT twice');
    try {
        work();
    } finally {
        db.exec('ROLLBACK TO twice');
        db.exec('RELEASE twice');
    }
    return work();
}
