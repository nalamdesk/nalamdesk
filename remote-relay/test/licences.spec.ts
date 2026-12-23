// The check that keeps every library compatible with AGPL-3.0.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error: a plain script, run by CI as it is.
import { fits, misfits } from '../../scripts/check-licences.mjs';

describe('licence check', () => {
    it('takes a licence that fits, or any side of a choice that does', () => {
        for (const licence of ['MIT', 'Apache-2.0', 'AGPL-3.0-only', '(MIT AND Zlib)', 'MIT OR CC0-1.0',
            '(BSD-3-Clause OR GPL-2.0)', 'MIT OR SEE LICENSE IN FEEL-FREE.md', '(MIT OR GPL-2.0-only) AND ISC']) {
            expect(fits(licence), licence).toBe(true);
        }
        for (const licence of ['GPL-2.0', 'GPL-2.0-only', 'SSPL-1.0', 'BUSL-1.1', 'CC-BY-NC-4.0', 'UNLICENSED',
            'SEE LICENSE IN LICENSE', 'MIT AND SSPL-1.0', 'Apache-2.0 WITH Commons-Clause', '', undefined]) {
            expect(fits(licence), String(licence)).toBe(false);
        }
    });

    it('reads every locked package, also those that say it the old way or not at all', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'licences-'));
        try {
            const manifest = (name: string, content: object) => {
                fs.mkdirSync(path.join(dir, 'node_modules', name), { recursive: true });
                fs.writeFileSync(path.join(dir, 'node_modules', name, 'package.json'), JSON.stringify(content));
            };
            manifest('old', { licenses: [{ type: 'MIT' }] });
            manifest('silent', {});
            fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({
                packages: {
                    '': { name: 'project' },
                    'node_modules/fine': { version: '1.0.0', license: 'MIT' },
                    'node_modules/closed': { version: '2.0.0', license: 'SSPL-1.0' },
                    'node_modules/old': { version: '1.0.0' },
                    'node_modules/silent': { version: '3.0.0' },
                    'node_modules/not-installed': { version: '1.0.0', optional: true }
                }
            }));
            expect(misfits(dir)).toEqual(['closed@2.0.0: SSPL-1.0', 'silent@3.0.0: no licence stated']);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
