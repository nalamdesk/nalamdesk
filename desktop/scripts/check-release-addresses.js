/**
 * Keeps a sandbox and our test cloud out of a public release. The NalamDesk
 * Cloud addresses are stamped into what is released, and an installed copy keeps
 * them until it is updated. A public release (NALAMDESK_PUBLIC_RELEASE=true)
 * leaves such an address out, so it ships without that cloud service; a test
 * build keeps it and stays a draft. Run directly, this says what the release
 * will carry.
 */
const ADDRESSES = ['NALAMDESK_RELAY_URL', 'NALAMDESK_BOOKING_API_URL', 'NALAMDESK_BACKUP_API_URL', 'NALAMDESK_BILLING_API_URL'];

/**
 * ABDM is in a developer or test build only, until NHA approves NalamDesk for
 * production. Then this turns true, and a release carries it.
 */
const ABDM_APPROVED_FOR_PRODUCTION = false;

function abdmInBuild(env) {
    return env.NALAMDESK_PUBLIC_RELEASE !== 'true' || ABDM_APPROVED_FOR_PRODUCTION;
}

/**
 * Sealed records go into an installer only when a test build asks for them.
 * A public release never carries the switch, whatever it is asked.
 */
function sealedInBuild(env) {
    return env.NALAMDESK_SEALED_INSTALLER === 'true' && env.NALAMDESK_PUBLIC_RELEASE !== 'true';
}

/** The test account's domain. Production has its own. */
const TEST_DOMAIN = 'cloud.nalamdesk.com';

/** A host that is for testing: named so, on this computer, a bare IP address, or under TEST_DOMAIN. */
function isTestHost(host) {
    return /(^|[.-])(test|testing|staging|stage|dev|uat|qa)([.-]|$)/.test(host)
        || /(^|\.)(localhost|local)\.?$/.test(host)
        || /^\[|^[0-9.]+$/.test(host)
        || host.replace(/\.$/, '') === TEST_DOMAIN || host.replace(/\.$/, '').endsWith(`.${TEST_DOMAIN}`);
}

/** Anything that names a sandbox or a test host, and anything that is not an https address at all. */
function refusedAddresses(env) {
    return ADDRESSES.filter((name) => {
        const value = (env[name] || '').trim();
        if (!value) return false;
        try {
            const url = new URL(value);
            return url.protocol !== 'https:' || /sandbox/i.test(url.host + url.pathname) || isTestHost(url.hostname);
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
            : `::warning::This release leaves out ${list}: a test, sandbox or unusable address. It ships without that cloud service.`);
    }
    const release = { ...process.env, NALAMDESK_PUBLIC_RELEASE: String(!testBuild) };
    const relay = stampedAddress(release, 'NALAMDESK_RELAY_URL');
    const abdm = abdmInBuild(release);
    if (!abdm) console.log('This release is built without ABDM: NalamDesk is not yet approved for production.');
    if (!relay) console.log(`::warning::This release cannot pair with NalamDesk Cloud${abdm ? ', so ABDM runs in demo mode' : ''}.`);
    if (!testBuild && !(relay && stampedAddress(release, 'NALAMDESK_BOOKING_API_URL'))) {
        console.log(relay
            ? 'This release has no booking address, so it offers no online booking.'
            : 'With no relay, it offers neither pairing nor online booking.');
    }
}

module.exports = { abdmInBuild, refusedAddresses, sealedInBuild, stampedAddress };
