#!/usr/bin/env node
// Refuses any library whose licence does not fit AGPL-3.0, which NalamDesk is
// published under. Run after `npm ci`:
//
//   node scripts/check-licences.mjs desktop remote-relay

import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

/** Licences that may be combined with AGPL-3.0, or ship beside it (fonts and data). */
const COMPATIBLE = new Set([
    'MIT', 'MIT-0', 'ISC', '0BSD', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0', 'BlueOak-1.0.0', 'Python-2.0',
    'Unlicense', 'CC0-1.0', 'Zlib', 'WTFPL', 'MPL-2.0', 'LGPL-2.1-or-later', 'LGPL-3.0', 'LGPL-3.0-only',
    'LGPL-3.0-or-later', 'GPL-3.0', 'GPL-3.0-only', 'GPL-3.0-or-later', 'AGPL-3.0', 'AGPL-3.0-only',
    'AGPL-3.0-or-later', 'OFL-1.1', 'CC-BY-3.0', 'CC-BY-4.0'
]);

/** Reads an SPDX expression: any side of an OR may be taken, both sides of an AND apply. */
export function fits(expression) {
    // A pointer to a file is one unknown licence, not several words.
    const text = String(expression ?? '').replace(/SEE LICEN[CS]E IN \S+/g, 'SEE-FILE');
    const tokens = text.match(/\(|\)|[^\s()]+/g) ?? [];
    let at = 0;
    const either = () => {
        let ok = both();
        while (tokens[at] === 'OR') {
            at++;
            ok = both() || ok;
        }
        return ok;
    };
    const both = () => {
        let ok = one();
        while (tokens[at] === 'AND') {
            at++;
            ok = one() && ok;
        }
        return ok;
    };
    const one = () => {
        if (tokens[at] !== '(') return COMPATIBLE.has(tokens[at++]);
        at++;
        const ok = either();
        at++;
        return ok;
    };
    const ok = either();
    return at === tokens.length && ok;
}

/** Older packages say it in other ways than `license: "MIT"`. */
function stated(manifest) {
    const list = manifest.licenses ?? manifest.license;
    if (Array.isArray(list)) return list.map((entry) => entry?.type ?? entry).join(' OR ');
    return typeof list === 'object' && list ? list.type : list;
}

/** `name: licence` for every locked package that does not fit. */
export function misfits(project) {
    const lock = JSON.parse(fs.readFileSync(path.join(project, 'package-lock.json'), 'utf8'));
    const found = [];
    for (const [location, entry] of Object.entries(lock.packages)) {
        if (!location || entry.link) continue;
        let licence = entry.license;
        if (!licence) {
            const manifest = path.join(project, location, 'package.json');
            // An optional package that did not install is not shipped.
            if (!fs.existsSync(manifest) && entry.optional) continue;
            licence = fs.existsSync(manifest) ? stated(JSON.parse(fs.readFileSync(manifest, 'utf8'))) : undefined;
        }
        if (!fits(licence)) found.push(`${location.split('node_modules/').pop()}@${entry.version}: ${licence ?? 'no licence stated'}`);
    }
    return found;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
    const projects = process.argv.slice(2);
    let failed = !projects.length;
    for (const project of projects) {
        const found = misfits(project);
        if (found.length) {
            failed = true;
            console.error(`${project}: these licences do not fit AGPL-3.0, or are not known to:\n  ${found.join('\n  ')}`);
        } else {
            console.log(`${project}: every locked package fits AGPL-3.0.`);
        }
    }
    process.exit(failed ? 1 : 0);
}
