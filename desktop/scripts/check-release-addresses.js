/**
 * Stops a release that would pair clinics with a sandbox. The NalamDesk Cloud
 * addresses are stamped into what is released, and an installed copy keeps
 * them until it is updated. NALAMDESK_TEST_BUILD=true lets one through on purpose.
 */
const ADDRESSES = ['NALAMDESK_RELAY_URL', 'NALAMDESK_BOOKING_API_URL', 'NALAMDESK_BACKUP_API_URL'];

/** Anything that names a sandbox, and anything that is not an https address at all. */
function refusedAddresses(env) {
    return ADDRESSES.filter((name) => {
        const value = (env[name] || '').trim();
        if (!value) return false;
        try {
            const url = new URL(value);
            return url.protocol !== 'https:' || /sandbox/i.test(url.host + url.pathname);
        } catch {
            return true;
        }
    });
}

if (require.main === module) {
    const found = refusedAddresses(process.env);
    if (found.length) {
        const list = found.map((name) => `${name}=${process.env[name]}`).join(', ');
        if (process.env.NALAMDESK_TEST_BUILD === 'true') {
            console.log(`::warning::Test build with ${list}. It stays a draft and is not for real clinics.`);
        } else {
            console.error(`::error::This release would ship a sandbox or unusable address: ${list}. Change the repository variable, or run again with "Test build" ticked.`);
            process.exit(1);
        }
    }
}

module.exports = { refusedAddresses };
