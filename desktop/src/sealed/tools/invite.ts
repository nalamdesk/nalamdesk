/**
 * Makes an invitation that lets one clinic sign up:
 *
 *     npm run sealed:invite -- --data <journal folder>
 */
import { JournalStore } from '../../server/sealed-journal/store';

async function main() {
    const at = process.argv.indexOf('--data');
    const data = at >= 0 ? process.argv[at + 1] : process.env['NALAMDESK_SEALED_DATA'];
    if (!data) throw new Error('Give --data');
    console.log(await new JournalStore(data).createInvite());
}

main().catch((error) => {
    console.error(error.message);
    process.exit(1);
});
