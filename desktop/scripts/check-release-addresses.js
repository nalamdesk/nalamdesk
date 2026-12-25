/**
 * Stops a release that would pair clinics with a sandbox. The NalamDesk Cloud
 * addresses are stamped into what is released, and an installed copy keeps
 * them until it is updated. NALAMDESK_TEST_BUILD=true lets one through on purpose.
 */
const ADDRESSES = ['NALAMDESK_RELAY_URL', 'NALAMDESK_BOOKING_API_URL', 'NALAMDESK_BACKUP_API_URL'];

/** A stage's sandbox is served as `<service>-sandbox.<zone>`. */
function sandboxAddresses(env) {
    return ADDRESSES.filter((name) => {
        try {
            return new URL(env[name]).hostname.split('.')[0].endsWith('-sandbox');
        } catch {
            // Not set, or not an address: the app uses neither.
            return false;
        }
    });
}

if (require.main === module) {
    const found = sandboxAddresses(process.env);
    if (found.length) {
        const list = found.map((name) => `${name}=${process.env[name]}`).join(', ');
        if (process.env.NALAMDESK_TEST_BUILD === 'true') {
            console.log(`::warning::Test build with sandbox addresses: ${list}. It is not for real clinics.`);
        } else {
            console.error(`::error::This release would use the sandbox: ${list}. Change the repository variable, or run again with "Test build" ticked.`);
            process.exit(1);
        }
    }
}

module.exports = { sandboxAddresses };
