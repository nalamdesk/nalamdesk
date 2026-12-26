#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execSync } = require('node:child_process');
const { abdmInBuild, stampedAddress, withTestAddresses } = require('./check-release-addresses');

const pkg = require('../package.json');

function resolveCommit() {
    if (process.env.NALAMDESK_BUILD_COMMIT) return process.env.NALAMDESK_BUILD_COMMIT;
    if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA;
    try {
        return execSync('git rev-parse HEAD', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
        return null;
    }
}

const fromCheckout = fs.existsSync(path.join(__dirname, '..', '..', '.git'));
const addresses = withTestAddresses(process.env, fromCheckout);

const identity = {
    version: pkg.version,
    commit: resolveCommit(),
    buildId: process.env.GITHUB_RUN_ID || process.env.NALAMDESK_BUILD_ID || null,
    // A public release offers only the cloud services it has an address for.
    publicRelease: process.env.NALAMDESK_PUBLIC_RELEASE === 'true',
    // False leaves ABDM out of the screens and refuses its calls.
    abdm: abdmInBuild(process.env),
    // NalamDesk Cloud addresses (#154); a build without them cannot pair.
    relayUrl: stampedAddress(addresses, 'NALAMDESK_RELAY_URL'),
    bookingApiUrl: stampedAddress(addresses, 'NALAMDESK_BOOKING_API_URL'),
    // Private cloud backup; a build without it does not offer it.
    backupApiUrl: stampedAddress(addresses, 'NALAMDESK_BACKUP_API_URL'),
    // Paying for a cloud plan; a build without it has no Plan screen.
    billingApiUrl: stampedAddress(addresses, 'NALAMDESK_BILLING_API_URL')
};

const dest = path.join(__dirname, '..', 'build-identity.json');
fs.writeFileSync(dest, `${JSON.stringify(identity, null, 2)}\n`);
console.log(`[stamp-build-identity] ${dest} version=${identity.version} commit=${identity.commit || 'none'}`);
