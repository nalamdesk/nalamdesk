// node --test scripts/ci/changed-areas.test.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AREAS, areasFor, plan } from './changed-areas.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);

const wanted = (files, base = 'develop') => {
    const result = plan({ event: 'pull_request', base, files });
    return AREAS.filter((area) => result[area]);
};

test('a relay change with a docs page runs the relay and the cloud app only', () => {
    assert.deepEqual(wanted(['cloud/relay/src/handler.ts', 'docs/architecture/cloud-relay.md']), ['relay', 'cloud_app']);
});

test('a screen change runs the desktop checks only', () => {
    assert.deepEqual(wanted(['desktop/src/renderer/app/app.component.ts']), ['desktop']);
});

test('shared code runs everything that depends on it', () => {
    assert.deepEqual(wanted(['cloud/shared/src/signing.ts']), ['relay', 'shared', 'cloud_app', 'core', 'backup', 'billing', 'desktop']);
    assert.deepEqual(wanted(['desktop/src/shared/terms.ts']), ['fhir', 'clinics', 'backup', 'billing', 'desktop']);
});

test('a path no rule names runs every check', () => {
    assert.deepEqual(wanted(['something-new/index.ts']), AREAS);
    assert.deepEqual(wanted(['.github/workflows/feature-ci.yml']), AREAS);
    assert.deepEqual(wanted([]), AREAS);
});

test('prose alone runs nothing', () => {
    assert.deepEqual(wanted(['README.md', 'docs/TERMS.md', 'cloud/relay/README.md']), []);
});

test('a pull request into master and a run started by hand run everything', () => {
    for (const input of [{ event: 'pull_request', base: 'master' }, { event: 'workflow_dispatch', base: '' }]) {
        const result = plan({ ...input, files: ['README.md'] });
        assert.equal(result.full, true);
        assert.ok(AREAS.every((area) => result[area]));
    }
    assert.equal(plan({ event: 'pull_request', base: 'develop', files: ['desktop/a.ts'] }).full, false);
});

test('a push to master builds the desktop app only', () => {
    const result = plan({ event: 'push', base: '', files: [] });
    assert.deepEqual(AREAS.filter((area) => result[area]), ['desktop']);
    assert.equal(result.full, false);
});

// The rules above are written by hand. These follow what the code really reads
// from another folder, so a new import cannot go untested.
const resolveImport = (from, spec) => {
    if (!spec.startsWith('.')) return null;
    const base = join(dirname(from), spec);
    const stem = base.replace(/\.js$/, '');
    return [base, `${stem}.ts`, `${stem}.mts`, `${stem}.mjs`, `${stem}.json`, `${stem}/index.ts`]
        .find((path) => tracked.includes(path)) ?? null;
};

const imports = (file) => {
    const source = readFileSync(join(root, file), 'utf8');
    return [...source.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)['"](\.[^'"\n]+)['"]/g)]
        .map((match) => resolveImport(file, match[1])).filter(Boolean);
};

const areaOfFolder = {
    'cloud/relay': 'relay', 'cloud/backup': 'backup', 'cloud/billing': 'billing', 'cloud/clinics': 'clinics',
    'cloud/core': 'core', 'cloud/shared': 'shared', 'remote-relay': 'remote_relay', desktop: 'desktop'
};

test('every file a package imports from outside runs that package', () => {
    for (const [folder, area] of Object.entries(areaOfFolder)) {
        const queue = tracked.filter((file) => file.startsWith(`${folder}/`) && /\.(ts|mts|mjs)$/.test(file) && existsSync(join(root, file)));
        const seen = new Set(queue);
        while (queue.length) {
            for (const next of imports(queue.pop())) {
                if (!next.startsWith(`${folder}/`)) {
                    assert.ok(areasFor(relative(root, join(root, next))).includes(area), `${next} is used by ${folder}: add ${area} to its rule`);
                }
                if (!seen.has(next) && /\.(ts|mts|mjs)$/.test(next)) { seen.add(next); queue.push(next); }
            }
        }
    }
});
