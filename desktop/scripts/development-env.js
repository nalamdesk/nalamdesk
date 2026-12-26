const fs = require('node:fs');
const path = require('node:path');
const dotenv = require('dotenv');

function loadDevelopmentEnv() {
    const repoRoot = path.resolve(__dirname, '../..');
    dotenv.config({ path: path.join(repoRoot, '.env.development') });

    const localEnv = path.join(repoRoot, '.env.local');
    if (fs.existsSync(localEnv)) {
        dotenv.config({ path: localEnv, override: true });
    }
}

function getDesktopAngularPort() {
    loadDevelopmentEnv();
    const rawPort = process.env.NALAMDESK_DESKTOP_ANGULAR_PORT;
    const port = Number(rawPort || 4200);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`Invalid NALAMDESK_DESKTOP_ANGULAR_PORT: ${rawPort}`);
    }
    return port;
}

/**
 * A build made on a developer's computer takes its cloud addresses from
 * `.env.local`, as `npm start` does. CI and release builds set their own.
 */
function loadLocalBuildEnv(env = process.env) {
    if (env.CI || env.NALAMDESK_PUBLIC_RELEASE !== undefined || env.NALAMDESK_NO_DOTENV === '1') return;
    const given = new Set(Object.keys(env));
    loadDevelopmentEnv();
    const added = Object.keys(process.env).filter((name) => /^NALAMDESK_\w+_URL$/.test(name) && !given.has(name) && process.env[name]);
    if (added.length) {
        const list = added.map((name) => `${name}=${process.env[name]}`).join(', ');
        console.warn(`[local build] Cloud addresses from .env files: ${list}. This build is for testing, not for a clinic.`);
    }
}

module.exports = { getDesktopAngularPort, loadLocalBuildEnv };
