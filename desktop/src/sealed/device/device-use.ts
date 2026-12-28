/**
 * When each device last had the records open, kept in the records themselves:
 * the service is not asked, so it cannot have a device removed by saying so.
 * One that nobody opens for a long time is lost, broken or forgotten, and is
 * removed like any other, after which its copy stays shut (`split.ts`).
 */
import type { DatabaseService } from '../../main/services/DatabaseService';
import { isRecoveryDevice } from '../../shared/sealed/recovery';
import type { SealedDevice } from './sealed-device';

/** Only days on which some device was used count, so a clinic closed for a month loses none. */
export const UNUSED_DAYS = 30;
const LOOK_EVERY_MS = 60 * 60 * 1000;

const dayOf = (ms: number) => {
    const date = new Date(ms);
    return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, '0')).join('-');
};

const others = (device: SealedDevice) => Object.keys(device.devices.current).filter((id) => !isRecoveryDevice(id) && id !== device.id);

/** Made here, not in a migration, so that only sealed records have them. */
function tables(records: DatabaseService) {
    const db = records.rawDb();
    const made = () => !!db.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'sealed_device_use'`).get();
    return { db, made };
}

/** Says that this device is in use today. Saves once a day, and reads only for the rest of it. */
export async function noteUse(device: SealedDevice): Promise<void> {
    const today = dayOf(device.now());
    await device.run((records) => {
        const { db, made } = tables(records);
        const last = (id: string) => db.prepare('SELECT day FROM sealed_device_use WHERE device = ?').get(id)?.day as string | undefined;
        if (made() && last(device.id) === today) return;
        db.exec('CREATE TABLE IF NOT EXISTS sealed_device_use (device TEXT PRIMARY KEY, day TEXT NOT NULL)');
        db.exec('CREATE TABLE IF NOT EXISTS sealed_days_open (day TEXT PRIMARY KEY)');
        const note = db.prepare('INSERT OR REPLACE INTO sealed_device_use (device, day) VALUES (?, ?)');
        note.run(device.id, today);
        // One not heard of before counts from now.
        const rest = others(device);
        for (const id of rest) if (!last(id)) note.run(id, today);
        for (const { device: id } of db.prepare('SELECT device FROM sealed_device_use').all() as Array<{ device: string }>) {
            if (id !== device.id && !rest.includes(id)) db.prepare('DELETE FROM sealed_device_use WHERE device = ?').run(id);
        }
        db.prepare('INSERT OR IGNORE INTO sealed_days_open (day) VALUES (?)').run(today);
        db.prepare('DELETE FROM sealed_days_open WHERE day NOT IN (SELECT day FROM sealed_days_open ORDER BY day DESC LIMIT ?)').run(UNUSED_DAYS + 1);
    });
}

/** The day each device last had the records open. */
export function lastUsed(device: SealedDevice): Promise<Record<string, string>> {
    return device.run((records) => {
        const { db, made } = tables(records);
        if (!made()) return {};
        return Object.fromEntries((db.prepare('SELECT device, day FROM sealed_device_use').all() as Array<{ device: string; day: string }>)
            .map((row) => [row.device, row.day]));
    });
}

/** Never this device, so that one is always left. */
export async function unusedDevices(device: SealedDevice): Promise<string[]> {
    const last = await lastUsed(device);
    return device.run((records) => {
        const since = (day: string) => tables(records).db.prepare('SELECT COUNT(*) AS days FROM sealed_days_open WHERE day > ?').get(day).days as number;
        return others(device).filter((id) => last[id] && since(last[id]) >= UNUSED_DAYS);
    });
}

/** Notes it now and through the day, for pages that are left open, and does `also` after. Returns what stops it. */
export function watchUse(device: SealedDevice, also: () => Promise<void> = async () => undefined): () => void {
    // Without a connection it is noted the next time round.
    const look = () => noteUse(device).then(also).catch((error) => console.warn('[sealed] the use of this device was not noted', error));
    void look();
    const timer = setInterval(() => void look(), LOOK_EVERY_MS);
    return () => clearInterval(timer);
}
