/**
 * Makes a made-up two-year clinic in a journal folder and prints one link per
 * device for the check page:
 *
 *     npm run sealed:check-clinic -- --data <journal folder> --origin https://host
 */
import { encodeTicket } from '../../shared/sealed/ticket';
import { JournalStore } from '../../server/sealed-journal/store';
import { encodeCheckLink } from '../check/check-link';
import { loadSqlite } from '../engine/load-sqlite';
import { madeUpClinic } from '../testing/made-up-clinic';

function option(name: string, fallback?: string): string {
    const at = process.argv.indexOf(`--${name}`);
    const value = at >= 0 ? process.argv[at + 1] : fallback;
    if (!value) throw new Error(`Give --${name}`);
    return value;
}

async function main() {
    const data = option('data');
    const origin = option('origin', 'http://localhost:3900').replace(/\/+$/, '');
    const patients = Number(option('patients', '5000'));
    const visits = Number(option('visits', '20000'));
    const devices = option('devices', 'iphone,android,safari,firefox').split(',');

    const log = console.log;
    console.log = () => undefined; // the records code narrates its migrations
    const clinic = await madeUpClinic(await loadSqlite(), new JournalStore(data), { devices, patients, visits });
    console.log = log;

    log(`Clinic ${clinic.id}: ${patients} patients, ${visits} visits, ${(clinic.counts.databaseBytes / 1e6).toFixed(1)} MB`);
    const ticket = encodeTicket({ clinic: clinic.id, keys: [clinic.key], devices: clinic.devices, seen: clinic.seen });
    for (const device of devices) {
        const link = encodeCheckLink({ device, signingKey: clinic.signingKeys[device], boxKey: clinic.boxKeys[device], ticket });
        log(`\n${device}:\n${origin}/check.html#${link}`);
    }
}

main().catch((error) => {
    console.error(error.message);
    process.exit(1);
});
