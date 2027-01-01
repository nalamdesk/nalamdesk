#!/usr/bin/env node
/**
 * Release notes for the GitHub Release in nalamdesk/nalamdesk (#49): one
 * clear download per computer, with the updater's files called out so
 * nobody installs them by mistake.
 *
 *   node scripts/release-notes.js v1.2.3
 */
'use strict';

function releaseNotes(tag) {
    const version = String(tag || '').replace(/^v/, '');
    if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error(`Not a release tag: ${tag}`);
    return [
        ...(version === '0.0.15' ? [
            '## Clinics with a server: update the server first',
            '',
            'If other computers join a NalamDesk Server, update the server to v0.0.15 before updating them.',
            'On an older server, visits with a review date or tests cannot be saved, and Pharmacy, Follow-ups,',
            'Reports, lab results and the queue board do not work.',
            '',
            '## Google Drive backup has stopped',
            '',
            'This version no longer uploads backups to Google Drive. If your clinic relied on it, open',
            'Settings, then Backup, and choose a backup copy folder (for example your Google Drive for desktop',
            'or OneDrive folder, or a USB disk). Copies already in Google Drive stay there.',
            ''
        ] : []),
        ...(version === '0.0.17' ? [
            '## Check prescriptions if you used Finish & Next',
            '',
            'In earlier versions, after Finish & Next the previous patient\'s medicines could stay in the next',
            'patient\'s prescription. Please check the prescriptions of patients seen that way. This update stops',
            'it from happening again, but it does not change records that are already saved.',
            '',
            'It also fixes the allergy alert, which could miss a medicine added to a reopened consultation.',
            '',
            'If other computers join a NalamDesk Server, update the server first, then each computer.',
            ''
        ] : []),
        ...(version === '0.0.18' ? [
            '## Known issue: check allergies yourself',
            '',
            'The allergy alert only compares the medicine name with the allergy recorded for the patient. For',
            'example, a penicillin allergy gives no alert for Augmentin, Moxikind or Amoxicillin, and an aspirin',
            'allergy gives none for Ecosprin. Check each patient\'s allergies before you prescribe.',
            '',
            '## Check prescriptions where a medicine was changed',
            '',
            'In earlier versions, changing the medicine on a prescription line could leave the previous',
            'medicine\'s strength on it. Please check the strength on prescriptions changed that way.',
            'One case remains: if you typed a name instead of picking it from the list and then change the name,',
            'the strength stays, so check it yourself.',
            '',
            '## Check past visits you edited',
            '',
            'In earlier versions, if you edited one past visit and then another, the allergy override reason of',
            'the first could be saved on the second. Please check that reason on past visits edited this way.',
            '',
            'This update fixes both, apart from the case above, but it does not change records that are already saved.',
            '',
            '## What is new',
            '',
            '- The app warns you before unsaved consultation notes are lost.',
            '- A finished visit can be corrected, and its prescription can be cancelled.',
            '- Copy to Current and condition presets ask before they replace medicines you typed.',
            '- A condition preset that loads slowly can no longer add medicines to the next patient.',
            '- Changing medicines after an allergy override asks for the reason again.',
            '- Staff screens fit a phone better, and the browser version can be installed on a phone.',
            '- The queue, dashboard and settings show current, stored information.',
            '',
            'If other computers join a NalamDesk Server, update the server first, then each computer.',
            ''
        ] : []),
        ...(version === '0.0.19' ? [
            '## Older computers: stay on v0.0.18',
            '',
            'This version does not run on macOS 12, Ubuntu 20.04 or Debian 11. It needs macOS 13, Ubuntu 22.04,',
            'Debian 12 or later. Do not update a computer or server that is older than that.',
            '',
            '## Check records saved in earlier versions',
            '',
            'This update fixes these faults, but it does not change records that are already saved.',
            '',
            '- Vitals: a consultation could show an earlier visit\'s reading without its date, save over it, or copy',
            '  it into today\'s notes. Correcting a past visit could change the latest reading instead. Check',
            '  vitals recorded or corrected that way.',
            '- Medicines: correcting an old prescription could change the dose of a current medicine, or list a',
            '  finished course as current. Check current medicines where you corrected a prescription.',
            '- Lab results: numbers typed with commas, such as 15,000, were not flagged high or low. Check them.',
            '',
            '## Allergy alert',
            '',
            'The alert now also checks ingredients and drug families, so a penicillin allergy warns on Augmentin',
            'and an aspirin allergy warns on Ecosprin. No doctor has reviewed these lists. It can still miss an',
            'allergy recorded as a brand name, or a brand you typed by hand. Keep checking allergies yourself.',
            '',
            '## Known issues',
            '',
            '- A lab result entered for the wrong patient cannot be removed yet.',
            '- If you type a medicine name instead of picking it from the list and then change the name, the',
            '  strength stays, so check it yourself.',
            '',
            '## What is new',
            '',
            '- A Payments page for the front desk: take a payment, print the receipt, refund, and close the day.',
            '- A consultation fee can be billed on its own.',
            '- Past visits can be read while you write, and Finish & Print prints the final prescription.',
            '- Prescriptions can be written from the keyboard, and dialogs work with the keyboard and screen readers.',
            '- Wrong join codes typed by others no longer cancel a code that is waiting to be used.',
            '- Restoring a backup no longer brings back removed computers. Staff sign in again after a restore.',
            '',
            'If other computers join a NalamDesk Server, update the server first, then each computer.',
            ''
        ] : []),
        '## Download NalamDesk',
        '',
        'Most clinics should download from [nalamdesk.com](https://nalamdesk.com/#get), which always offers the right file.',
        '',
        '| Computer | File to download |',
        '|---|---|',
        `| Windows | \`NalamDesk-Setup-${version}.exe\` |`,
        `| Linux (Ubuntu, Debian) | \`nalamdesk-desktop_${version}_amd64.deb\`, then \`sudo apt install ./nalamdesk-desktop_${version}_amd64.deb\` |`,
        '| macOS | Not signed yet. Use the website once the Mac download is available there. |',
        '',
        '## NalamDesk Server (self-hosted)',
        '',
        '| Server | File |',
        '|---|---|',
        `| Linux, Debian or Ubuntu | \`nalamdesk-server_${version}_amd64.deb\` or \`nalamdesk-server_${version}_arm64.deb\` |`,
        `| Other Linux | \`nalamdesk-server-${version}-linux-x64.tar.gz\` or \`nalamdesk-server-${version}-linux-arm64.tar.gz\` |`,
        `| Windows | \`nalamdesk-server-${version}-windows-x64.zip\` |`,
        `| Docker | \`docker pull ghcr.io/nalamdesk/nalamdesk-server:v${version}\` (amd64 and arm64) |`,
        '',
        'See the [self-hosting guide](https://github.com/nalamdesk/nalamdesk/blob/master/docs/self-hosting.md).',
        '',
        '## Other files',
        '',
        '`latest.yml`, `latest-mac.yml`, `latest-linux.yml`, the `.blockmap` files and the `.AppImage` are read by the',
        'in-app updater. You do not need to download them.',
        ''
    ].join('\n');
}

if (require.main === module) {
    try {
        process.stdout.write(releaseNotes(process.argv[2]));
    } catch (error) {
        console.error(error.message);
        process.exit(2);
    }
}

module.exports = { releaseNotes };
