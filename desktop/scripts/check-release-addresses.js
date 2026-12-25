/**
 * Keeps a sandbox out of a public release. The NalamDesk Cloud addresses are
 * stamped into what is released, and an installed copy keeps them until it is
 * updated. A public release (NALAMDESK_PUBLIC_RELEASE=true) leaves such an
 * address out, so it ships without that cloud service; a test build keeps it
 * and stays a draft. Run directly, this says what the release will carry.
 */
const ADDRESSES = ['NALAMDESK_RELAY_URL', 'NALAMDESK_BOOKING_API_URL', 'NALAMDESK_BACKUP_API_URL', 'NALAMDESK_BILLING_API_URL'];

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

/** What to stamp for one address: nothing where a public release must not carry it. */
function stampedAddress(env, name) {
    if (env.NALAMDESK_PUBLIC_RELEASE === 'true' && refusedAddresses(env).includes(name)) return null;
    return env[name] || null;
}

if (require.main === module) {
    const testBuild = process.env.NALAMDESK_TEST_BUILD === 'true';
    const found = refusedAddresses(process.env);
    if (found.length) {
        const list = found.map((name) => `${name}=${process.env[name]}`).join(', ');
        console.log(testBuild
            ? `::warning::Test build with ${list}. It stays a draft and is not for real clinics.`
            : `::warning::This release leaves out ${list}: a sandbox or unusable address. It ships without that cloud service.`);
    }
    const relay = stampedAddress({ ...process.env, NALAMDESK_PUBLIC_RELEASE: String(!testBuild) }, 'NALAMDESK_RELAY_URL');
    if (!relay) console.log('::warning::This release cannot pair with NalamDesk Cloud, so ABDM runs in demo mode.');
}

module.exports = { refusedAddresses, stampedAddress };
