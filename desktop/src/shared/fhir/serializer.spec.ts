import { describe, it, expect } from 'vitest';
import {
    buildOpConsultRecord, buildIpsDocument, buildPrescriptionRecord, stableUuid,
    type EncounterExportInput
} from './serializer';
import { FHIR_FIXTURES } from './fixtures';
import { parseClinicalBundle } from './parser';

const byType = (bundle: any, type: string): any[] =>
    bundle.entry.filter((e: any) => e.resource?.resourceType === type).map((e: any) => e.resource);

function fixture(): EncounterExportInput {
    return {
        patient: {
            id: 1, name: 'Asha Worker', mobile: '9876543210', age: 34,
            gender: 'Female', address: '12 Main Road', abhaAddress: 'asha@sbx'
        },
        practitioner: { id: 10, name: 'Dr. Smith', licenseNumber: 'MED-12345', specialty: 'General' },
        clinic: { name: 'Nalam Clinic', address: 'Chennai' },
        encounter: {
            id: 7, date: '2026-09-20T10:00:00.000Z', diagnosis: 'Acute pharyngitis',
            symptoms: 'Sore throat for 2 days', examinationNotes: 'Throat congested'
        },
        prescriptions: [
            { medicine: 'Amoxicillin 500mg', dosage: '500mg', route: 'Oral', frequency: '1-0-1', duration: '3 days', instruction: 'After Food' },
            { medicine: 'Paracetamol', dosage: '500mg', route: 'Oral', frequency: 'SOS', duration: '3 days' }
        ],
        allergies: [
            { substance: 'Penicillin', criticality: 'high', severity: 'severe', reaction: 'Rash', status: 'active' },
            { substance: 'Dust', status: 'inactive' }
        ],
        conditions: [
            { name: 'Type 2 Diabetes', code: 'E11.9', status: 'active', onsetDate: '2020-01-01' }
        ],
        vitals: {
            systolic_bp: 120, diastolic_bp: 80, pulse: 72, temperature: 98.6,
            temperatureUnits: '°F', spo2: 98, weight: 62, weightUnits: 'kg', height: 160
        }
    };
}

describe('buildOpConsultRecord', () => {
    it('emits a document bundle with ordered sections', () => {
        const { bundle, warnings } = buildOpConsultRecord(fixture(), '2026-09-20T10:00:00.000Z');
        expect(bundle.resourceType).toBe('Bundle');
        expect(bundle.type).toBe('document');
        const composition: any = bundle.entry[0].resource;
        expect(composition.resourceType).toBe('Composition');
        expect(composition.title).toContain('OP Consultation');
        expect(composition.section.map((s: any) => s.title)).toEqual([
            'Chief complaints', 'Physical examination', 'Allergies', 'Medical history', 'Medications'
        ]);
        expect(warnings.join(' ')).toContain('SOS');
    });

    it('carries practitioner provenance and patient identity', () => {
        const { bundle } = buildOpConsultRecord(fixture(), '2026-09-20T10:00:00.000Z');
        const practitioner: any = bundle.entry.find((e) => e.resource?.resourceType === 'Practitioner')?.resource;
        expect(JSON.stringify(practitioner)).toContain('MED-12345');
        const patient: any = bundle.entry.find((e) => e.resource?.resourceType === 'Patient')?.resource;
        expect(JSON.stringify(patient)).toContain('asha@sbx');
    });

    it('codes vitals with LOINC and prescriptions with structural timing', () => {
        const { bundle } = buildOpConsultRecord(fixture(), '2026-09-20T10:00:00.000Z');
        const observations: any[] = bundle.entry
            .filter((e) => e.resource?.resourceType === 'Observation')
            .map((e) => e.resource);
        const codes = observations.flatMap((o) => o.code?.coding?.map((c: any) => c.code) || []);
        expect(codes).toEqual(['85354-9', '8867-4', '8310-5', '2708-6', '29463-7', '8302-2', '29545-1']);
        const bp = observations[0];
        expect(bp.component.map((c: any) => c.code.coding[0].code)).toEqual(['8480-6', '8462-4']);
        const requests: any[] = bundle.entry
            .filter((e) => e.resource?.resourceType === 'MedicationRequest')
            .map((e) => e.resource);
        expect(requests).toHaveLength(2);
        expect(requests[0].dosageInstruction[0].timing.repeat).toMatchObject({ frequency: 2, periodUnit: 'd' });
        const practitioner = byType(bundle, 'Practitioner')[0];
        expect(requests[0].requester).toMatchObject({ reference: `urn:uuid:${practitioner.id}` });
    });

    it('keeps unmapped frequencies as text with a warning instead of dropping', () => {
        const { bundle, warnings } = buildOpConsultRecord(fixture(), '2026-09-20T10:00:00.000Z');
        const requests: any[] = bundle.entry
            .filter((e) => e.resource?.resourceType === 'MedicationRequest')
            .map((e) => e.resource);
        const sos = requests.find((r) => r.medicationCodeableConcept?.text === 'Paracetamol');
        expect(sos.dosageInstruction[0].text).toContain('SOS');
        expect(warnings.join(' ')).toContain('SOS');
    });

    it('codes typed Latin schedules through the parser', () => {
        const input = fixture();
        input.prescriptions = [
            { medicine: 'Amoxicillin', dosage: '500mg', route: 'Oral', frequency: 'BID', duration: '3 days' },
            { medicine: 'Cetirizine', dosage: '10mg', route: 'Oral', frequency: 'prn', duration: '5 days' }
        ];
        const { bundle, warnings } = buildOpConsultRecord(input, '2026-09-20T10:00:00.000Z');
        const requests: any[] = bundle.entry
            .filter((e) => e.resource?.resourceType === 'MedicationRequest')
            .map((e) => e.resource);
        const bid = requests.find((r) => r.medicationCodeableConcept?.text === 'Amoxicillin');
        expect(bid.dosageInstruction[0].timing.repeat).toMatchObject({ frequency: 2, periodUnit: 'd' });
        expect(warnings.join(' ')).not.toContain('BID');
    });

    it('omits inactive allergies and blank lines without warnings', () => {
        const input = fixture();
        input.prescriptions = [
            { medicine: '   ' },
            { medicine: 'Cetirizine', dosage: '10mg', route: 'Oral', frequency: '1-0-0', duration: '5 days' }
        ];
        const { bundle, warnings } = buildOpConsultRecord(input, '2026-09-20T10:00:00.000Z');
        const allergies: any[] = bundle.entry
            .filter((e) => e.resource?.resourceType === 'AllergyIntolerance')
            .map((e) => e.resource);
        expect(allergies).toHaveLength(1);
        expect(allergies[0].code.text).toBe('Penicillin');
        expect(warnings).toHaveLength(0);
        const requests = bundle.entry.filter((e) => e.resource?.resourceType === 'MedicationRequest');
        expect(requests).toHaveLength(1);
    });

    it('omits incomplete prescription lines with the missing fields named', () => {
        const input = fixture();
        input.prescriptions = [
            { medicine: 'Cetirizine' },
            { medicine: 'Cetirizine', dosage: '10mg', route: 'Oral', frequency: '1-0-0', duration: '5 days' }
        ];
        const { bundle, warnings } = buildOpConsultRecord(input, '2026-09-20T10:00:00.000Z');
        const requests = bundle.entry.filter((e) => e.resource?.resourceType === 'MedicationRequest');
        expect(requests).toHaveLength(1);
        expect(warnings.join(' ')).toContain('dosage, route, frequency, duration');
    });

    it('carries reaction severity on allergy resources', () => {
        const { bundle } = buildOpConsultRecord(fixture(), '2026-09-20T10:00:00.000Z');
        const allergy: any = bundle.entry
            .find((e) => e.resource?.resourceType === 'AllergyIntolerance')?.resource;
        expect(allergy.reaction[0].severity).toBe('severe');
        expect(allergy.reaction[0].manifestation[0].text).toBe('Rash');
    });

    it('keeps every entry paired with its own reference', () => {
        const { bundle } = buildOpConsultRecord(fixture(), '2026-09-20T10:00:00.000Z');
        expect(bundle.entry[0].resource?.resourceType).toBe('Composition');
        const urls = bundle.entry.map((e) => e.fullUrl);
        expect(new Set(urls).size).toBe(urls.length);
        for (const entry of bundle.entry) {
            expect(entry.fullUrl).toBe(`urn:uuid:${entry.resource?.id}`);
            expect(entry.fullUrl).toMatch(/^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        }
    });

    it('gives each section its own entries plus the findings narrative', () => {
        const { bundle } = buildOpConsultRecord(fixture(), '2026-09-20T10:00:00.000Z');
        const composition: any = bundle.entry[0].resource;
        const byTitle = new Map(composition.section.map((s: any) => [s.title, s]));
        // Every section entry must resolve to a real bundle entry.
        const known = new Set(bundle.entry.map((e) => e.fullUrl));
        for (const section of composition.section) {
            for (const entry of section.entry) {
                expect(known.has(entry.reference)).toBe(true);
            }
        }
        const kindOf = new Map(bundle.entry.map((e) => [e.fullUrl, e.resource?.resourceType]));
        const kinds = (title: string) => (byTitle.get(title) as any).entry.map((e: any) => kindOf.get(e.reference));
        // Each NRCeS section slice only admits its own resource types.
        expect(new Set(kinds('Medications'))).toEqual(new Set(['MedicationRequest']));
        expect(new Set(kinds('Chief complaints'))).toEqual(new Set(['Condition']));
        expect(new Set(kinds('Physical examination'))).toEqual(new Set(['Observation']));
        expect(new Set(kinds('Allergies'))).toEqual(new Set(['AllergyIntolerance']));
        expect(new Set(kinds('Medical history'))).toEqual(new Set(['Condition']));
        const complaints: any = byTitle.get('Chief complaints');
        expect(complaints.text.div).toContain('Sore throat');
        expect(complaints.text.div).toContain('Acute pharyngitis');
        expect((byTitle.get('Physical examination') as any).text.div).toContain('Throat congested');
    });

    it('defaults all timestamps to the encounter date', () => {
        const input = fixture();
        const { bundle } = buildOpConsultRecord(input);
        const composition: any = bundle.entry[0].resource;
        expect(composition.date).toBe(input.encounter.date);
        const request: any = bundle.entry
            .find((e) => e.resource?.resourceType === 'MedicationRequest')?.resource;
        expect(request.authoredOn).toBe(input.encounter.date);
    });

    it('normalizes database timestamps to FHIR dateTime', () => {
        const input = fixture();
        input.encounter.date = '2026-09-18 10:00:00';
        const { bundle } = buildOpConsultRecord(input);
        const composition: any = bundle.entry[0].resource;
        expect(composition.date).toBe('2026-09-18T10:00:00.000Z');
        const encounter: any = bundle.entry
            .find((e) => e.resource?.resourceType === 'Encounter')?.resource;
        expect(encounter.period.start).toBe('2026-09-18T10:00:00.000Z');
    });

    it('escapes clinical text inside namespace-qualified narrative', () => {
        const input = fixture();
        input.encounter.symptoms = 'nausea & vomiting <severe>';
        const { bundle } = buildOpConsultRecord(input, '2026-09-20T10:00:00.000Z');
        const composition: any = bundle.entry[0].resource;
        const complaints = composition.section.find((s: any) => s.title === 'Chief complaints');
        expect(complaints.text.div).toContain('xmlns="http://www.w3.org/1999/xhtml"');
        expect(complaints.text.div).toContain('nausea &amp; vomiting &lt;severe&gt;');
        expect(complaints.text.div).not.toContain('<severe>');
    });

    it('parses durations into real quantities', () => {
        const { bundle } = buildOpConsultRecord(fixture(), '2026-09-20T10:00:00.000Z');
        const request: any = bundle.entry
            .find((e) => e.resource?.resourceType === 'MedicationRequest')?.resource;
        expect(request.dispenseRequest.expectedSupplyDuration).toEqual({ value: 3, unit: 'days', system: 'http://unitsofmeasure.org', code: 'd' });
    });

    it('keeps unparseable durations as text instead of losing them', () => {
        const input = fixture();
        input.prescriptions = [
            { medicine: 'Amoxicillin 500mg', dosage: '500mg', route: 'Oral', frequency: '1-0-1', duration: 'until review' }
        ];
        const { bundle, warnings } = buildOpConsultRecord(input, '2026-09-20T10:00:00.000Z');
        const request: any = bundle.entry
            .find((e) => e.resource?.resourceType === 'MedicationRequest')?.resource;
        expect(request.dispenseRequest?.expectedSupplyDuration).toBeUndefined();
        expect(request.dosageInstruction[0].text).toContain('for until review');
        expect(warnings.join(' ')).toContain('until review');
    });

    it('exports the validity window for finite courses', () => {
        const input = fixture();
        input.prescriptions = [
            { medicine: 'Amoxicillin 500mg', dosage: '500mg', route: 'Oral', frequency: '1-0-1', duration: '1 month' }
        ];
        const today = new Date().toISOString();
        const start = today.slice(0, 10);
        const expected = new Date(Date.UTC(Number(start.slice(0, 4)), Number(start.slice(5, 7)) - 1, Number(start.slice(8, 10))));
        expected.setUTCDate(expected.getUTCDate() + 30);
        const { bundle } = buildOpConsultRecord(input, today);
        const request: any = bundle.entry
            .find((e) => e.resource?.resourceType === 'MedicationRequest')?.resource;
        expect(request.dispenseRequest.validityPeriod).toMatchObject({ start, end: expected.toISOString().slice(0, 10) });
        expect(request.status).toBe('active');
    });

    it('exports long-finished courses as completed instead of active', () => {
        const input = fixture();
        input.prescriptions = [
            { medicine: 'Amoxicillin 500mg', dosage: '500mg', route: 'Oral', frequency: '1-0-1', duration: '3 days' }
        ];
        const { bundle } = buildOpConsultRecord(input, '2020-01-01T10:00:00.000Z');
        const request: any = bundle.entry
            .find((e) => e.resource?.resourceType === 'MedicationRequest')?.resource;
        expect(request.dispenseRequest.validityPeriod).toMatchObject({ start: '2020-01-01', end: '2020-01-04' });
        expect(request.status).toBe('completed');
    });

    it('leaves open-ended courses active with no validity window', () => {
        const input = fixture();
        input.prescriptions = [
            { medicine: 'Amoxicillin 500mg', dosage: '500mg', route: 'Oral', frequency: '1-0-1', duration: 'until review' }
        ];
        const { bundle } = buildOpConsultRecord(input, '2026-09-20T10:00:00.000Z');
        const request: any = bundle.entry
            .find((e) => e.resource?.resourceType === 'MedicationRequest')?.resource;
        expect(request.dispenseRequest?.validityPeriod).toBeUndefined();
        expect(request.validityPeriod).toBeUndefined();
        expect(request.status).toBe('active');
    });

    it('preserves nonterminal condition statuses', () => {
        const input = fixture();
        input.conditions = [{ name: 'Asthma', status: 'remission' }];
        const { bundle } = buildOpConsultRecord(input, '2026-09-20T10:00:00.000Z');
        const condition = byType(bundle, 'Condition').find((c) => c.code.text === 'Asthma');
        expect(condition.clinicalStatus.coding[0].code).toBe('remission');
    });

    it('preserves timezone offsets instead of shifting them to UTC midnight math', () => {
        const input = fixture();
        input.encounter.date = '2026-09-20T10:00:00+05:30';
        const { bundle } = buildOpConsultRecord(input);
        const composition: any = bundle.entry[0].resource;
        expect(composition.date).toBe('2026-09-20T04:30:00.000Z');
    });

    it('maps Other gender to other, not unknown', () => {
        const input = fixture();
        input.patient.gender = 'Other';
        const { bundle } = buildOpConsultRecord(input, '2026-09-20T10:00:00.000Z');
        const patient: any = bundle.entry
            .find((e) => e.resource?.resourceType === 'Patient')?.resource;
        expect(patient.gender).toBe('other');
    });

    it('identifies document bundles deterministically', () => {
        const { bundle } = buildOpConsultRecord(fixture(), '2026-09-20T10:00:00.000Z');
        expect(bundle.identifier?.system).toBeTruthy();
        const again = buildOpConsultRecord(fixture(), '2026-09-20T10:00:00.000Z').bundle;
        expect(again).toEqual(bundle);
        const other = buildOpConsultRecord({ ...fixture(), encounter: { ...fixture().encounter, id: 8 } }, '2026-09-20T10:00:00.000Z').bundle;
        expect(other.identifier?.value).not.toBe(bundle.identifier?.value);
    });

    it('carries registry identifiers when configured', () => {
        const input = fixture();
        input.clinic.registryId = 'HFR-12345';
        input.practitioner.registryId = 'HPR-67890';
        const { bundle } = buildOpConsultRecord(input, '2026-09-20T10:00:00.000Z');
        const organization: any = bundle.entry
            .find((e) => e.resource?.resourceType === 'Organization')?.resource;
        expect(organization.identifier).toEqual(
            expect.arrayContaining([expect.objectContaining({ value: 'HFR-12345' })]));
        const practitioner: any = bundle.entry
            .find((e) => e.resource?.resourceType === 'Practitioner')?.resource;
        expect(practitioner.identifier).toEqual(
            expect.arrayContaining([expect.objectContaining({ value: 'HPR-67890' })]));
    });

    it('falls back to local identifiers when no registry IDs are configured', () => {
        const input = fixture();
        delete (input.practitioner as any).licenseNumber;
        const { bundle } = buildOpConsultRecord(input, '2026-09-20T10:00:00.000Z');
        const [organization] = byType(bundle, 'Organization');
        expect(organization.identifier).toEqual([expect.objectContaining({ system: 'https://nalamdesk.app/fhir/clinic', value: 'Nalam Clinic' })]);
        const [practitioner] = byType(bundle, 'Practitioner');
        expect(practitioner.identifier).toEqual([expect.objectContaining({ system: 'https://nalamdesk.app/fhir/practitioner', value: '10' })]);
        expect(JSON.stringify(bundle)).not.toContain('facility.ndhm.gov.in');
    });

    it('identifies the encounter with its care context reference', () => {
        const input = fixture();
        (input.encounter as any).careContextRef = 'OP-2026-0042';
        const { bundle } = buildOpConsultRecord(input, '2026-09-20T10:00:00.000Z');
        const encounter: any = bundle.entry
            .find((e) => e.resource?.resourceType === 'Encounter')?.resource;
        expect(encounter.identifier).toEqual(
            expect.arrayContaining([expect.objectContaining({ value: 'OP-2026-0042' })]));
    });

    it('builds coded IPS sections instead of the OPConsult layout', () => {
        const { bundle } = buildIpsDocument(fixture(), '2026-09-20T10:00:00.000Z');
        const composition: any = bundle.entry[0].resource;
        const byTitle = new Map(composition.section.map((s: any) => [s.title, s]));
        expect([...byTitle.keys()]).toEqual([
            'Medication Summary', 'Allergies and Intolerances', 'Active Problems', 'Results'
        ]);
        expect(byTitle.get('Medication Summary').code.coding[0].code).toBe('10160-0');
        expect(byTitle.get('Allergies and Intolerances').code.coding[0].code).toBe('48765-2');
        const meds = byTitle.get('Medication Summary');
        const kindOf = new Map(bundle.entry.map((e) => [e.fullUrl, e.resource?.resourceType]));
        expect(meds.entry.every((e: any) => kindOf.get(e.reference) === 'MedicationRequest')).toBe(true);
        expect(JSON.stringify(bundle)).not.toContain('nrces.in/ndhm/fhir/r4/StructureDefinition');
    });
});

describe('buildIpsDocument', () => {
    it('emits a patient summary composition with the same clinical core', () => {
        const { bundle } = buildIpsDocument(fixture(), '2026-09-20T10:00:00.000Z');
        const composition: any = bundle.entry[0].resource;
        expect(composition.title).toContain('Patient Summary');
        expect(composition.type.coding[0].code).toBe('60591-5');
        const kinds = bundle.entry.map((e) => e.resource?.resourceType);
        expect(kinds).toEqual(expect.arrayContaining(
            ['Composition', 'Patient', 'Practitioner', 'Encounter', 'Condition', 'AllergyIntolerance', 'Observation', 'MedicationRequest']));
    });
});

describe('NRCeS conformance (ndhm.in 6.5.0)', () => {
    const NRCES = 'https://nrces.in/ndhm/fhir/r4/StructureDefinition';

    it('claims the DocumentBundle and OPConsultRecord profiles with the fixed SNOMED codes', () => {
        const { bundle } = buildOpConsultRecord(FHIR_FIXTURES['full']!);
        expect(bundle.meta).toMatchObject({ versionId: '1', profile: [`${NRCES}/DocumentBundle`] });
        const composition: any = bundle.entry[0]!.resource;
        expect(composition.meta.profile).toEqual([`${NRCES}/OPConsultRecord`]);
        expect(composition.type.coding).toEqual([{ system: 'http://snomed.info/sct', code: '371530004', display: 'Clinical consultation report' }]);
        expect(composition.section.map((s: any) => s.code.coding[0].code)).toEqual(['422843007', '425044008', '722446000', '371529009', '721912009']);
        expect(composition.custodian.reference).toBe(`urn:uuid:${byType(bundle, 'Organization')[0].id}`);
        for (const entry of bundle.entry.slice(1)) {
            expect(entry.resource?.meta?.profile?.[0]).toMatch(new RegExp(`^${NRCES}/`));
        }
    });

    it('gives Patient, Practitioner and Organization the typed identifiers the profiles require', () => {
        const { bundle } = buildOpConsultRecord(FHIR_FIXTURES['full']!);
        const [patient] = byType(bundle, 'Patient');
        expect(patient.identifier.map((i: any) => i.type.coding[0].code)).toEqual(['MR', 'ABHA']);
        const [practitioner] = byType(bundle, 'Practitioner');
        expect(practitioner.identifier.map((i: any) => i.type.coding[0].code)).toEqual(['MD', 'HPIN']);
        const [organization] = byType(bundle, 'Organization');
        expect(organization.identifier).toEqual([expect.objectContaining({ system: 'https://facility.ndhm.gov.in', value: 'IN3310000001' })]);
        expect(organization.identifier[0].type.coding[0].code).toBe('PRN');
    });

    it('dates the complaint and diagnosis with the visit, and no problem-list entry', () => {
        const conditions = byType(buildOpConsultRecord(FHIR_FIXTURES['full']!).bundle, 'Condition');
        const visit = new Date(FHIR_FIXTURES['full']!.encounter.date!).toISOString();
        const dated = conditions.filter((c: any) => c.recordedDate);
        const listed = conditions.filter((c: any) => c.category?.[0]?.coding?.[0]?.code === 'problem-list-item');
        expect(dated.length).toBeGreaterThanOrEqual(2);
        expect(dated.every((c: any) => c.recordedDate === visit)).toBe(true);
        expect(listed.every((c: any) => !c.recordedDate)).toBe(true);
    });

    it('records the diagnosis on the encounter, provisional or final', () => {
        const full = buildOpConsultRecord(FHIR_FIXTURES['full']!).bundle;
        const [encounter] = byType(full, 'Encounter');
        expect(encounter.class.code).toBe('AMB');
        expect(encounter.diagnosis[0].use.coding[0].code).toBe('148006');
        const diagnosis = byType(full, 'Condition').find((c) => c.code.text === 'Acute pharyngitis');
        expect(encounter.diagnosis[0].condition.reference).toBe(`urn:uuid:${diagnosis.id}`);
        expect(diagnosis.category[0].coding[0].code).toBe('encounter-diagnosis');
        const final = byType(buildOpConsultRecord(FHIR_FIXTURES['celsius']!).bundle, 'Encounter')[0];
        expect(final.diagnosis[0].use.coding[0].code).toBe('39154008');
    });

    it('sends vitals as vital-signs observations with UCUM units', () => {
        const full = byType(buildOpConsultRecord(FHIR_FIXTURES['full']!).bundle, 'Observation')
            .filter((o) => o.category[0].coding[0].code !== 'exam');
        for (const observation of full) {
            expect(observation.category[0].coding[0].code).toBe('vital-signs');
            expect(observation.effectiveDateTime).toBe('2026-09-20T10:00:00.000Z');
            for (const quantity of [observation.valueQuantity, ...(observation.component || []).map((c: any) => c.valueQuantity)].filter(Boolean)) {
                expect(quantity.system).toBe('http://unitsofmeasure.org');
                expect(quantity.code).toBeTruthy();
            }
        }
        expect(full.find((o) => o.code.coding[0].code === '8310-5').valueQuantity.code).toBe('[degF]');
        const celsius = byType(buildOpConsultRecord(FHIR_FIXTURES['celsius']!).bundle, 'Observation');
        expect(celsius.find((o) => o.code.coding[0].code === '8310-5').valueQuantity.code).toBe('Cel');
        expect(celsius.find((o) => o.code.coding[0].code === '29463-7').valueQuantity.code).toBe('[lb_av]');
    });

    it('sends the examination note as an entry, because the ABHA app shows only entries', () => {
        const { bundle } = buildOpConsultRecord(FHIR_FIXTURES['full']!);
        const note = byType(bundle, 'Observation').find((o) => o.category[0].coding[0].code === 'exam');
        expect(note.valueString).toBe('Throat congested');
        expect(note.code.text).toBe('Examination');
        const composition: any = bundle.entry[0]!.resource;
        const exam = composition.section.find((s: any) => s.title === 'Physical examination');
        expect(exam.entry.map((e: any) => e.reference)).toContain(`urn:uuid:${note.id}`);
        expect(exam.text.div).toContain('Throat congested');
        expect(parseClinicalBundle(bundle).observations).toContainEqual({ text: 'Examination', value: 'Throat congested' });
    });

    it('sends no examination entry for a blank note', () => {
        const input = FHIR_FIXTURES['full']!;
        const { bundle } = buildOpConsultRecord({ ...input, encounter: { ...input.encounter, examinationNotes: '  ' } });
        expect(byType(bundle, 'Observation').some((o) => o.category[0].coding[0].code === 'exam')).toBe(false);
    });

    it('leaves out empty sections and still has one for a visit with nothing recorded', () => {
        const { bundle } = buildOpConsultRecord(FHIR_FIXTURES['minimal']!);
        const composition: any = bundle.entry[0]!.resource;
        expect(composition.section).toHaveLength(1);
        expect(composition.section[0].code.coding[0].code).toBe('422843007');
        expect(composition.section[0].entry).toBeUndefined();
        expect(composition.section[0].text.div).toContain('No clinical details');
        const celsius: any = buildOpConsultRecord(FHIR_FIXTURES['celsius']!).bundle.entry[0]!.resource;
        expect(celsius.section.map((s: any) => s.title)).toEqual(['Chief complaints', 'Physical examination', 'Medications']);
        for (const section of celsius.section) expect(section.entry?.length || section.text).toBeTruthy();
    });

    it('builds a PrescriptionRecord whose one section lists typed MedicationRequest entries', () => {
        const { bundle, warnings } = buildPrescriptionRecord(FHIR_FIXTURES['full']!);
        expect(bundle).not.toBeNull();
        const composition: any = bundle!.entry[0]!.resource;
        expect(composition.meta.profile).toEqual([`${NRCES}/PrescriptionRecord`]);
        expect(composition.type.coding[0]).toEqual({ system: 'http://snomed.info/sct', code: '440545006', display: 'Prescription record' });
        expect(composition.section).toHaveLength(1);
        expect(composition.section[0].entry).toHaveLength(3);
        expect(composition.section[0].entry.every((e: any) => e.type === 'MedicationRequest')).toBe(true);
        expect(byType(bundle, 'Observation')).toHaveLength(0);
        expect(warnings.join(' ')).toContain('SOS');
        // Its ids differ from the OP consult's for the same visit.
        const op = buildOpConsultRecord(FHIR_FIXTURES['full']!).bundle;
        expect(bundle!.identifier?.value).not.toBe(op.identifier?.value);
    });

    it('returns no prescription record when no line passes the export gate', () => {
        const result = buildPrescriptionRecord(FHIR_FIXTURES['minimal']!);
        expect(result.bundle).toBeNull();
        expect(result.warnings.join(' ')).toContain('no prescription record');
    });

    it('derives stable, well-formed UUIDs', () => {
        expect(stableUuid('a')).toBe(stableUuid('a'));
        expect(stableUuid('a')).not.toBe(stableUuid('b'));
        const ids = new Set(Array.from({ length: 2000 }, (_, i) => stableUuid(`seed-${i}`)));
        expect(ids.size).toBe(2000);
        for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    });
});
