/**
 * Checks the FHIR documents NalamDesk sends over ABDM against the official
 * HL7 FHIR validator with the NRCeS package (ndhm.in), the profiles ABDM
 * names for health-record exchange. Exits non-zero on any error.
 *
 *   npm run fhir:validate
 *
 * Needs Java 17+. The validator jar is downloaded once to
 * ~/.cache/nalamdesk/validator_cli-<version>.jar (or set FHIR_VALIDATOR_JAR);
 * the validator caches the ndhm.in package under ~/.fhir/packages.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { FHIR_FIXTURES } from '../src/shared/fhir/fixtures';
import { buildOpConsultRecord, buildPrescriptionRecord } from '../src/shared/fhir/serializer';

const VALIDATOR_VERSION = '7.0.10';
const NRCES_PACKAGE = 'ndhm.in#6.5.0';
const VALIDATOR_URL = `https://github.com/hapifhir/org.hl7.fhir.core/releases/download/${VALIDATOR_VERSION}/validator_cli.jar`;

function validatorJar(): string {
    if (process.env['FHIR_VALIDATOR_JAR']) return process.env['FHIR_VALIDATOR_JAR'];
    const dir = join(homedir(), '.cache', 'nalamdesk');
    const jar = join(dir, `validator_cli-${VALIDATOR_VERSION}.jar`);
    if (!existsSync(jar)) {
        mkdirSync(dir, { recursive: true });
        console.log(`Downloading the HL7 FHIR validator ${VALIDATOR_VERSION}...`);
        execFileSync('curl', ['-fsSL', '-o', jar, VALIDATOR_URL], { stdio: 'inherit' });
    }
    return jar;
}

const out = mkdtempSync(join(tmpdir(), 'nalamdesk-fhir-'));
const files: string[] = [];
for (const [name, input] of Object.entries(FHIR_FIXTURES)) {
    const documents = {
        [`${name}-opconsult`]: buildOpConsultRecord(input).bundle,
        [`${name}-prescription`]: buildPrescriptionRecord(input).bundle
    };
    for (const [file, bundle] of Object.entries(documents)) {
        if (!bundle) continue;
        const path = join(out, `${file}.json`);
        writeFileSync(path, JSON.stringify(bundle, null, 2));
        files.push(path);
    }
}

const report = join(out, 'report.json');
try {
    execFileSync('java', ['-jar', validatorJar(), ...files, '-version', '4.0.1', '-ig', NRCES_PACKAGE, '-tx', 'n/a', '-output', report], {
        stdio: ['ignore', 'ignore', 'inherit']
    });
} catch {
    // The validator exits non-zero when it finds errors; the report says which.
}
if (!existsSync(report)) {
    console.error('The validator wrote no report.');
    process.exit(2);
}
const parsed = JSON.parse(readFileSync(report, 'utf8'));
const outcomes: any[] = parsed.resourceType === 'Bundle' ? parsed.entry.map((e: any) => e.resource) : [parsed];
let errors = 0;
for (const outcome of outcomes) {
    const file = (outcome.extension || []).find((x: any) => String(x.url).includes('file'))?.valueString ?? '';
    const bad = (outcome.issue || []).filter((i: any) => i.severity === 'error' || i.severity === 'fatal');
    errors += bad.length;
    console.log(`${bad.length === 0 ? 'ok  ' : 'FAIL'} ${file.split('/').pop()} (${bad.length} errors)`);
    for (const issue of bad) {
        console.log(`     ${(issue.expression || issue.location || [''])[0]}: ${issue.details?.text}`);
    }
}
console.log(`${files.length} documents, ${errors} errors against ${NRCES_PACKAGE}.`);
process.exit(errors === 0 ? 0 : 1);
