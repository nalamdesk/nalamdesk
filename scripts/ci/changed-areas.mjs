// Which of Feature CI's checks a run needs (.github/workflows/feature-ci.yml).
//
// A pull request into develop runs the checks for the paths it changed. A pull
// request into master, or a run started by hand, runs everything. A push to
// master builds the desktop app only, which also packages it.
//
// A path no rule names runs every check, so a new folder is tested until
// somebody writes down here what it needs.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const AREAS = ['relay', 'remote_relay', 'fhir', 'shared', 'cloud_app', 'core', 'clinics', 'backup', 'billing', 'desktop'];

// What depends on each path. Every rule that matches counts; an empty list
// means no Feature CI check reads the path.
const RULES = [
    // These decide what runs, so a change to them runs everything.
    [/^(\.github\/workflows\/feature-ci\.yml$|scripts\/ci\/)/, AREAS],
    // The desktop tests read the release and packaging workflows.
    [/^\.github\//, ['desktop']],
    [/^scripts\/check-licences\.mjs$/, ['desktop', 'remote_relay']],

    [/^desktop\//, ['desktop']],
    [/^desktop\/src\/shared\//, ['fhir', 'backup', 'billing']],
    [/^desktop\/scripts\/validate-fhir\.mts$/, ['fhir']],
    // Imported by the backup and billing tests.
    [/^desktop\/src\/main\/(cloud\/|services\/DeviceKeyStore\.ts$)/, ['backup', 'billing']],
    // The sign-up page states the version of the published terms.
    [/^desktop\/src\/shared\/terms\.ts$/, ['clinics']],

    [/^remote-relay\//, ['remote_relay']],

    // Booking has its own workflow (booking-ci.yml); here it is part of the cloud app.
    [/^cloud\/booking\//, ['cloud_app']],
    [/^cloud\/relay\//, ['relay', 'cloud_app']],
    [/^cloud\/backup\//, ['backup', 'billing', 'cloud_app']],
    [/^cloud\/billing\//, ['billing', 'cloud_app']],
    [/^cloud\/clinics\//, ['clinics']],
    [/^cloud\/core\//, ['core', 'relay', 'backup', 'billing', 'clinics', 'cloud_app']],
    // The desktop app signs its requests against these vectors.
    [/^cloud\/shared\//, ['shared', 'core', 'relay', 'backup', 'billing', 'cloud_app', 'desktop']],
    // Read by a desktop test.
    [/^cloud\/backup\/test\/protocol\.json$/, ['desktop']],
    // The one app, its stage settings and its install script.
    [/^cloud\/(app\.ts$|config\.ts$|config\/|cdk\.json$|package(-lock)?\.json$|deploy\/)/, ['cloud_app', 'core', 'relay', 'backup', 'billing']],
    // Built by pages-ci.yml.
    [/^cloud\/documentation\//, []],

    // Built by deploy-landing.yml.
    [/^landing\//, []],
    [/^(LICENSE|\.gitignore|\.stylelintignore|sonar-project\.properties)$/, []]
];

/** The areas one changed path needs. */
export function areasFor(path) {
    // Markdown is prose wherever it is.
    if (path.endsWith('.md')) return [];
    const matched = RULES.filter(([pattern]) => pattern.test(path));
    if (!matched.length) return AREAS;
    return [...new Set(matched.flatMap(([, areas]) => areas))];
}

/** What a run needs: `full` for the whole suite, and a flag for each area. */
export function plan({ event, base, files }) {
    const full = event === 'workflow_dispatch' || (event === 'pull_request' && base === 'master');
    let wanted;
    if (full) wanted = AREAS;
    else if (event === 'push') wanted = ['desktop'];
    // No list of files is no reason to skip anything.
    else wanted = files.length ? files.flatMap(areasFor) : AREAS;
    return { full, ...Object.fromEntries(AREAS.map((area) => [area, wanted.includes(area)])) };
}

function main() {
    const event = process.env.EVENT_NAME;
    const base = process.env.BASE_REF;
    // A pull request is checked out as its merge into the base, so the first
    // parent is the base. Without rename detection a moved file counts at both ends.
    const files = event === 'pull_request' && base !== 'master'
        ? execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', 'HEAD^1', 'HEAD'], { encoding: 'utf8' })
            .split('\0').filter(Boolean)
        : [];
    const outputs = Object.entries(plan({ event, base, files })).map(([name, value]) => `${name}=${value}`).join('\n');
    console.log(`${files.length} changed files\n${outputs}`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${outputs}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
