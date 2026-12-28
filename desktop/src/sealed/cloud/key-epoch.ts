/**
 * Which removals each facility's signing key has outlived. The key is in the
 * records, so a device that has since been removed may have a copy.
 */
import type { DatabaseService } from '../../main/services/DatabaseService';

const databaseOf = (records: DatabaseService) => (records as any).db;

export function keyEpochs(records: DatabaseService): Map<number, number> {
    const db = databaseOf(records);
    if (!db.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'sealed_key_epoch'`).get()) return new Map();
    const rows = db.prepare('SELECT facility_id, epoch FROM sealed_key_epoch').all() as Array<{ facility_id: number; epoch: number }>;
    return new Map(rows.map((row) => [Number(row.facility_id), Number(row.epoch)]));
}

export function noteKeyEpoch(records: DatabaseService, facilityId: number, epoch: number): void {
    const db = databaseOf(records);
    // Made here, not in a migration, so that only sealed records have it.
    db.exec('CREATE TABLE IF NOT EXISTS sealed_key_epoch (facility_id INTEGER PRIMARY KEY, epoch INTEGER NOT NULL)');
    db.prepare('INSERT OR REPLACE INTO sealed_key_epoch (facility_id, epoch) VALUES (?, ?)').run(facilityId, epoch);
}
