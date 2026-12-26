/**
 * Makes an invitation that lets one clinic sign up, or takes an unused one back:
 *
 *     npm run sealed:invite -- --data <journal folder> [--cancel <invitation>]
 */
import { JournalStore } from '../../server/sealed-journal/store';

const option = (name: string) => {
    const at = process.argv.indexOf(name);
    return at >= 0 ? process.argv[at + 1] : undefined;
};

async function main() {
    const data = option('--data') ?? process.env['NALAMDESK_SEALED_DATA'];
    if (!data) throw new Error('Give --data');
    const store = new JournalStore(data);
    if (!process.argv.includes('--cancel')) {
        console.log(await store.createInvite());
        return;
    }
    const invite = option('--cancel');
    if (!invite) throw new Error('Give the invitation after --cancel');
    if (!await store.cancelInvite(invite)) throw new Error('No unused invitation like that');
    console.log('Cancelled.');
}

main().catch((error) => {
    console.error(error.message);
    process.exit(1);
});
