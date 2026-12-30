/**
 * Clinical-record serializer: ABDM OPConsultRecord and PrescriptionRecord
 * (NRCeS FHIR IG, ndhm.in 6.5.0) plus an HL7 IPS patient summary.
 *
 * Pure functions over an explicit input contract so main, renderer, and
 * tests share one implementation with no I/O. Partial exports are honest:
 * lines that fail the NRCeS gate are omitted from MedicationRequest entries
 * and reported in `warnings` instead of being silently dropped or invented.
 *
 * Every entry is addressed `urn:uuid:<id>`, with ids derived from the
 * encounter so a re-export of the same visit produces the same document.
 * The output is checked against the official HL7 validator with the NRCeS
 * package by `npm run fhir:validate` (scripts/validate-fhir.mjs).
 */

import type {
    AllergyIntolerance, Bundle, CodeableConcept, Coding, Composition, CompositionSection,
    Condition, Dosage, Encounter, Identifier, MedicationRequest, Observation, Organization,
    Patient, Practitioner, Quantity, Reference, Resource
} from './r4';
import {
    DOCUMENT_TYPE, FREQUENCY_PATTERN, IPS_SECTIONS, NRCES_PROFILE, OP_CONSULT_SECTIONS,
    SNOMED, isExportableMedicationRequest
} from './nrces';
import { parseFrequency, durationEndDate } from '../clinical-timing';

export interface ExportPrescriptionLine {
    medicine: string;
    dosage?: string;
    route?: string;
    frequency?: string;
    duration?: string;
    instruction?: string;
}

export interface ExportAllergy {
    substance: string;
    criticality?: string;
    severity?: string;
    reaction?: string;
    status?: string;
}

export interface ExportCondition {
    name: string;
    code?: string;
    status?: string;
    onsetDate?: string;
}

export interface ExportVitals {
    systolic_bp?: number | null;
    diastolic_bp?: number | null;
    pulse?: number | null;
    temperature?: number | null;
    temperatureUnits?: string;
    spo2?: number | null;
    weight?: number | null;
    weightUnits?: string;
    height?: number | null;
}

export interface EncounterExportInput {
    patient: {
        id: number | string;
        name: string;
        mobile?: string;
        age?: number | null;
        gender?: string;
        dob?: string | null;
        address?: string;
        abhaAddress?: string | null;
    };
    practitioner: { id: number | string; name: string; licenseNumber?: string; specialty?: string; registryId?: string };
    clinic: { name: string; address?: string; registryId?: string };
    encounter: {
        id: number | string;
        date?: string;
        diagnosis?: string;
        diagnosisType?: string;
        symptoms?: string;
        examinationNotes?: string;
        careContextRef?: string | null;
    };
    prescriptions?: ExportPrescriptionLine[];
    allergies?: ExportAllergy[];
    conditions?: ExportCondition[];
    vitals?: ExportVitals | null;
}

export interface ExportResult {
    bundle: Bundle;
    warnings: string[];
}

export interface PrescriptionExportResult {
    /** Null when no prescription line passed the export gate. */
    bundle: Bundle | null;
    warnings: string[];
}

type DocumentKind = 'op-consult' | 'prescription' | 'ips';

const LOINC = 'http://loinc.org';
const UCUM = 'http://unitsofmeasure.org';
const V2_0203 = 'http://terminology.hl7.org/CodeSystem/v2-0203';
const NDHM_IDENTIFIER_TYPE = 'https://nrces.in/ndhm/fhir/r4/CodeSystem/ndhm-identifier-type-code';
const VITAL_SIGNS_CATEGORY: CodeableConcept = {
    coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'vital-signs', display: 'Vital Signs' }],
    text: 'Vital Signs'
};

const EXAM_CATEGORY: CodeableConcept = {
    coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'exam', display: 'Exam' }],
    text: 'Exam'
};

/**
 * A UUID-shaped id that is the same every time for the same seed (128 bits
 * of a non-cryptographic hash, with the version and variant bits set). It
 * only has to be unique within one document and stable across re-exports.
 */
export function stableUuid(seed: string): string {
    let h1 = 1779033703, h2 = 3144134277, h3 = 1013904242, h4 = 2773480762;
    for (let i = 0; i < seed.length; i++) {
        const k = seed.charCodeAt(i);
        h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
        h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
        h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
        h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
    }
    h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
    h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
    h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
    h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
    h1 ^= h2 ^ h3 ^ h4;
    h2 ^= h1;
    h3 ^= h1;
    h4 ^= h1;
    const hex = [h1, h2, h3, h4].map((h) => (h >>> 0).toString(16).padStart(8, '0')).join('');
    const variant = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function escXml(value: string): string {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

// Normalizes stored dates to FHIR dateTime. SQLite CURRENT_TIMESTAMP rows
// arrive as `YYYY-MM-DD HH:MM:SS` (UTC, no separator or zone), which is not
// a valid FHIR instant; ISO inputs pass through `Date` untouched so their
// instants (including non-UTC offsets) survive exactly.
function toFhirDateTime(value?: string): string {
    const raw = String(value || '').trim();
    if (!raw) return new Date().toISOString();
    const sqlite = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}(?::\d{2})?)/.exec(raw);
    if (sqlite) {
        const parsed = new Date(`${sqlite[1]}T${sqlite[2]}Z`);
        if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
    }
    const parsed = new Date(raw);
    return Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
}

// Parses UI durations like `3 days` into a FHIR Duration, which must carry
// a UCUM time code. Anything else returns undefined so callers keep the
// duration as text instead of emitting a wrong or invalid number.
function supplyDuration(duration?: string): Quantity | undefined {
    const match = /^\s*(\d+(?:\.\d+)?)\s*([A-Za-z]*)\s*$/.exec(String(duration || ''));
    if (!match) return undefined;
    const units: Record<string, { unit: string; code: string }> = {
        '': { unit: 'days', code: 'd' }, d: { unit: 'days', code: 'd' }, day: { unit: 'days', code: 'd' }, days: { unit: 'days', code: 'd' },
        w: { unit: 'weeks', code: 'wk' }, wk: { unit: 'weeks', code: 'wk' }, week: { unit: 'weeks', code: 'wk' }, weeks: { unit: 'weeks', code: 'wk' },
        m: { unit: 'months', code: 'mo' }, mo: { unit: 'months', code: 'mo' }, month: { unit: 'months', code: 'mo' }, months: { unit: 'months', code: 'mo' }
    };
    const unit = units[match[2]!.toLowerCase()];
    if (!unit) return undefined;
    return { value: Number(match[1]), unit: unit.unit, system: UCUM, code: unit.code };
}

function dosageFor(line: ExportPrescriptionLine): Dosage {
    const dosage: Dosage = {};
    // Normalize first (issue #52): typed Latin folds to canonical, so BID
    // exports coded timing instead of a free-text warning.
    const pattern = FREQUENCY_PATTERN[parseFrequency(line.frequency || '')];
    if (pattern) {
        dosage.timing = {
            repeat: { frequency: pattern.frequency, period: pattern.period, periodUnit: pattern.periodUnit }
        };
    } else if (line.frequency) {
        dosage.text = line.frequency;
    }
    if (line.route) dosage.route = { text: line.route };
    if (line.dosage) dosage.text = [dosage.text, line.dosage].filter(Boolean).join(' ');
    return dosage;
}

function genderFor(value?: string): 'male' | 'female' | 'other' | 'unknown' {
    // `Other` (known to be outside male/female) is distinct from `unknown`
    // (not known); collapsing them loses an explicitly captured value.
    const normalized = String(value || '').toLowerCase();
    if (normalized.startsWith('f')) return 'female';
    if (normalized.startsWith('m')) return 'male';
    if (normalized.startsWith('o')) return 'other';
    return 'unknown';
}

function identifierType(system: string, code: string, display: string): CodeableConcept {
    return { coding: [{ system, code, display }] };
}

function narrative(lines: string[]): { status: string; div: string } | undefined {
    const items = lines.map((line) => line.trim()).filter((line) => line);
    if (items.length === 0) return undefined;
    return {
        status: 'generated',
        div: `<div xmlns="http://www.w3.org/1999/xhtml">${items.map((line) => `<p>${escXml(line)}</p>`).join('')}</div>`
    };
}

/** Builds one document: owns the entries, their ids and the references between them. */
class DocumentBuilder {
    readonly entries: Array<{ fullUrl: string; resource: Resource }> = [];
    readonly warnings: string[] = [];
    readonly patient: Reference;
    readonly practitioner: Reference;
    readonly organization: Reference;
    readonly encounter: Reference;

    constructor(readonly input: EncounterExportInput, readonly date: string, readonly kind: DocumentKind) {
        this.patient = this.add(this.patientResource(), 'patient', NRCES_PROFILE.Patient);
        this.practitioner = this.add(this.practitionerResource(), 'practitioner', NRCES_PROFILE.Practitioner);
        this.organization = this.add(this.organizationResource(), 'organization', NRCES_PROFILE.Organization);
        this.encounter = this.add(this.encounterResource(), 'encounter', NRCES_PROFILE.Encounter);
    }

    private get nrces(): boolean {
        return this.kind !== 'ips';
    }

    id(key: string): string {
        return stableUuid(`nalamdesk|${this.kind}|${this.input.patient.id}|${this.input.encounter.id}|${this.date}|${key}`);
    }

    /** Adds a resource with a stable id; returns a typed reference to it. */
    add(resource: Resource, key: string, profile?: string): Reference {
        const id = this.id(key);
        resource.id = id;
        if (profile && this.nrces) resource.meta = { profile: [profile] };
        const fullUrl = `urn:uuid:${id}`;
        this.entries.push({ fullUrl, resource });
        return { reference: fullUrl, type: resource.resourceType };
    }

    private patientResource(): Patient {
        const { patient } = this.input;
        const identifier: Identifier[] = [{
            type: identifierType(V2_0203, 'MR', 'Medical record number'),
            system: 'https://nalamdesk.app/fhir/patient',
            value: String(patient.id)
        }];
        if (patient.abhaAddress) {
            identifier.push({
                type: identifierType(NDHM_IDENTIFIER_TYPE, 'ABHA', 'Ayushman Bharat Health Account (ABHA) ID'),
                system: 'https://healthid.abdm.gov.in',
                value: patient.abhaAddress
            });
        }
        return {
            resourceType: 'Patient',
            identifier,
            name: [{ text: patient.name }],
            telecom: patient.mobile ? [{ system: 'phone', value: patient.mobile }] : undefined,
            gender: genderFor(patient.gender),
            birthDate: patient.dob || undefined,
            address: patient.address ? [{ text: patient.address }] : undefined
        };
    }

    private practitionerResource(): Practitioner {
        const { practitioner } = this.input;
        const identifier: Identifier[] = [];
        if (practitioner.licenseNumber) {
            identifier.push({
                type: identifierType(V2_0203, 'MD', 'Medical License number'),
                system: 'https://indianmedicalcouncil.gov.in/license',
                value: practitioner.licenseNumber
            });
        }
        if (practitioner.registryId) {
            identifier.push({
                type: identifierType(NDHM_IDENTIFIER_TYPE, 'HPIN', 'Health Practitioner ID issued by NDHM'),
                system: 'https://doctor.ndhm.gov.in',
                value: practitioner.registryId
            });
        }
        // The NRCeS profile needs an identifier; without a licence or HPR ID
        // the clinic's own user ID is the honest one.
        if (identifier.length === 0) {
            identifier.push({
                type: identifierType(NDHM_IDENTIFIER_TYPE, 'OIN', 'Other identifier'),
                system: 'https://nalamdesk.app/fhir/practitioner',
                value: String(practitioner.id)
            });
        }
        return { resourceType: 'Practitioner', identifier, name: [{ text: practitioner.name }] };
    }

    private organizationResource(): Organization {
        const { clinic } = this.input;
        const identifier: Identifier = clinic.registryId
            ? { type: identifierType(V2_0203, 'PRN', 'Provider number'), system: 'https://facility.ndhm.gov.in', value: clinic.registryId }
            : { type: identifierType(NDHM_IDENTIFIER_TYPE, 'OIN', 'Other identifier'), system: 'https://nalamdesk.app/fhir/clinic', value: clinic.name };
        return {
            resourceType: 'Organization',
            identifier: [identifier],
            name: clinic.name,
            address: clinic.address ? [{ text: clinic.address }] : undefined
        };
    }

    private encounterResource(): Encounter {
        const { encounter } = this.input;
        return {
            resourceType: 'Encounter',
            identifier: encounter.careContextRef
                ? [{ system: 'https://nalamdesk.app/fhir/care-context', value: encounter.careContextRef }]
                : undefined,
            status: 'finished',
            class: { system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode', code: 'AMB', display: 'ambulatory' },
            subject: this.patient,
            participant: [{ individual: this.practitioner }],
            period: { start: this.date },
            serviceProvider: this.organization
        };
    }

    composition(type: Coding, profile: string, title: string, section: CompositionSection[]): Composition {
        const composition: Composition = {
            resourceType: 'Composition',
            id: this.id('composition'),
            meta: this.nrces ? { profile: [profile] } : undefined,
            status: 'final',
            type: { coding: [type], text: type.display },
            subject: this.patient,
            encounter: this.encounter,
            date: this.date,
            author: [this.practitioner],
            title,
            custodian: this.organization,
            section
        };
        if (!composition.meta) delete composition.meta;
        return composition;
    }

    /** The document bundle, Composition first (bdl-11), identified per visit and kind. */
    bundle(composition: Composition): Bundle {
        const bundle: Bundle = {
            resourceType: 'Bundle',
            id: this.id('bundle'),
            meta: { versionId: '1', lastUpdated: this.date, profile: this.nrces ? [NRCES_PROFILE.DocumentBundle] : undefined },
            identifier: { system: 'https://nalamdesk.app/fhir/document', value: this.id('bundle') },
            type: 'document',
            timestamp: this.date,
            entry: [{ fullUrl: `urn:uuid:${composition.id}`, resource: composition }, ...this.entries]
        };
        if (!bundle.meta!.profile) delete bundle.meta!.profile;
        return bundle;
    }

    condition(text: string, key: string, options: { icd10?: string; status?: string; category?: 'encounter-diagnosis' | 'problem-list-item'; onset?: string } = {}): Reference {
        // The UI's lifecycle matches FHIR condition-clinical one-to-one; pass
        // recognized statuses through instead of collapsing them to `resolved`.
        const valid = ['active', 'recurrence', 'relapse', 'inactive', 'remission', 'resolved'];
        const status = valid.includes(options.status || '') ? options.status : undefined;
        // What this visit recorded carries its date. The day a problem-list
        // entry was first written down is not exported.
        const visited = options.category === 'problem-list-item' ? undefined : this.input.encounter.date;
        const condition: Condition = {
            resourceType: 'Condition',
            clinicalStatus: status
                ? { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-clinical', code: status }] }
                : undefined,
            category: options.category
                ? [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-category', code: options.category }] }]
                : undefined,
            // ICD-10 codings in the NRCeS profile need a display; the clinic's
            // own name for the condition is the display it chose.
            code: options.icd10
                ? { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10', code: options.icd10, display: text }], text }
                : { text },
            subject: this.patient,
            encounter: options.category === 'encounter-diagnosis' ? this.encounter : undefined,
            onsetDateTime: options.onset || undefined,
            recordedDate: visited ? toFhirDateTime(visited) : undefined
        };
        return this.add(condition, key, NRCES_PROFILE.Condition);
    }

    allergy(allergy: ExportAllergy, key: string): Reference {
        const criticality = allergy.criticality === 'high' ? 'high'
            : allergy.criticality === 'unable-to-assess' ? 'unable-to-assess' : 'low';
        const severity = allergy.severity === 'mild' || allergy.severity === 'moderate' || allergy.severity === 'severe'
            ? allergy.severity
            : allergy.severity === 'life-threatening' ? 'severe' : undefined;
        const resource: AllergyIntolerance = {
            resourceType: 'AllergyIntolerance',
            clinicalStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical', code: 'active' }] },
            type: 'allergy',
            criticality,
            code: { text: allergy.substance },
            patient: this.patient,
            reaction: allergy.reaction ? [{ manifestation: [{ text: allergy.reaction }], severity }] : undefined
        };
        return this.add(resource, key, NRCES_PROFILE.AllergyIntolerance);
    }

    /**
     * Vitals as FHIR vital-signs Observations: category, effective time and
     * UCUM quantities, and blood pressure as one panel with two components,
     * which is what the base vital-signs profiles the validator applies need.
     */
    vitals(vitals: ExportVitals | null | undefined): Reference[] {
        if (!vitals) return [];
        const refs: Reference[] = [];
        const quantity = (value: number, unit: string, code: string): Quantity => ({ value: Number(value), unit, system: UCUM, code });
        const loinc = (code: string, display: string): CodeableConcept => ({ coding: [{ system: LOINC, code, display }], text: display });
        const observation = (key: string, code: CodeableConcept, extra: Partial<Observation>): void => {
            refs.push(this.add({
                resourceType: 'Observation',
                status: 'final',
                category: [VITAL_SIGNS_CATEGORY],
                code,
                subject: this.patient,
                encounter: this.encounter,
                effectiveDateTime: this.date,
                ...extra
            } as Observation, key, NRCES_PROFILE.ObservationVitalSigns));
        };
        const present = (value: number | null | undefined): value is number => value != null && !Number.isNaN(Number(value));
        if (present(vitals.systolic_bp) && present(vitals.diastolic_bp)) {
            observation('vital-bp', loinc('85354-9', 'Blood pressure panel with all children optional'), {
                component: [
                    { code: loinc('8480-6', 'Systolic blood pressure'), valueQuantity: quantity(vitals.systolic_bp, 'mmHg', 'mm[Hg]') },
                    { code: loinc('8462-4', 'Diastolic blood pressure'), valueQuantity: quantity(vitals.diastolic_bp, 'mmHg', 'mm[Hg]') }
                ]
            });
        }
        if (present(vitals.pulse)) {
            observation('vital-pulse', loinc('8867-4', 'Heart rate'), { valueQuantity: quantity(vitals.pulse, 'beats/minute', '/min') });
        }
        if (present(vitals.temperature)) {
            const celsius = /c/i.test(vitals.temperatureUnits || '') && !/f/i.test(vitals.temperatureUnits || '');
            observation('vital-temperature', loinc('8310-5', 'Body temperature'), {
                valueQuantity: celsius ? quantity(vitals.temperature, '°C', 'Cel') : quantity(vitals.temperature, '°F', '[degF]')
            });
        }
        if (present(vitals.spo2)) {
            observation('vital-spo2', loinc('2708-6', 'Oxygen saturation in Arterial blood'), { valueQuantity: quantity(vitals.spo2, '%', '%') });
        }
        if (present(vitals.weight)) {
            const pounds = /lb/i.test(vitals.weightUnits || '');
            observation('vital-weight', loinc('29463-7', 'Body weight'), {
                valueQuantity: pounds ? quantity(vitals.weight, 'lb', '[lb_av]') : quantity(vitals.weight, 'kg', 'kg')
            });
        }
        if (present(vitals.height)) {
            observation('vital-height', loinc('8302-2', 'Body height'), { valueQuantity: quantity(vitals.height, 'cm', 'cm') });
        }
        return refs;
    }

    /**
     * The doctor's examination note as an Observation. The section's text holds
     * it too, but the ABHA app lists only a section's entries, so a note sent
     * as text alone never reaches the patient.
     */
    examination(): Reference[] {
        const note = this.input.encounter.examinationNotes?.trim();
        if (!note) return [];
        return [this.add({
            resourceType: 'Observation',
            status: 'final',
            category: [EXAM_CATEGORY],
            code: { coding: [{ system: LOINC, code: '29545-1', display: 'Physical findings Narrative' }], text: 'Examination' },
            subject: this.patient,
            encounter: this.encounter,
            effectiveDateTime: this.date,
            valueString: note
        } as Observation, 'examination', NRCES_PROFILE.Observation)];
    }

    medicationRequests(): Reference[] {
        const refs: Reference[] = [];
        (this.input.prescriptions || []).forEach((line, index) => {
            if (!line.medicine?.trim()) return;
            const request = this.medicationRequest(line);
            if (!request) return;
            if (!FREQUENCY_PATTERN[parseFrequency(line.frequency || '')] && line.frequency) {
                this.warnings.push(`Frequency kept as free text (no coded mapping): ${line.medicine} — ${line.frequency}`);
            }
            refs.push(this.add(request, `medication-${index}`, NRCES_PROFILE.MedicationRequest));
        });
        return refs;
    }

    private medicationRequest(line: ExportPrescriptionLine): MedicationRequest | null {
        const missing = (['dosage', 'route', 'frequency', 'duration'] as const)
            .filter((field) => !String(line[field] || '').trim());
        if (missing.length > 0) {
            this.warnings.push(`Prescription line omitted from export (needs ${missing.join(', ')}): ${line.medicine}`);
            return null;
        }
        const date = this.date;
        const request: MedicationRequest = {
            resourceType: 'MedicationRequest',
            status: 'active',
            intent: 'order',
            medicationCodeableConcept: { text: line.medicine },
            subject: this.patient,
            encounter: this.encounter,
            requester: this.practitioner,
            authoredOn: date,
            dosageInstruction: [dosageFor(line)]
        } as MedicationRequest;
        if (line.instruction) request.note = [{ text: line.instruction }];
        // Finite courses (KB-3) carry their validity window: a course whose end
        // date has passed exports as completed instead of living on as active.
        const courseEnd = durationEndDate(String(date).slice(0, 10), line.duration);
        const supply = supplyDuration(line.duration);
        if (courseEnd || supply) {
            request.dispenseRequest = {};
            if (courseEnd) {
                request.dispenseRequest.validityPeriod = { start: String(date).slice(0, 10), end: courseEnd };
                if (courseEnd < new Date().toISOString().slice(0, 10)) request.status = 'completed';
            }
            if (supply) request.dispenseRequest.expectedSupplyDuration = supply;
        }
        if (!supply && line.duration) {
            // Unparseable durations (e.g. `3-4 days`, `until review`) still
            // travel with the order as text so the duration is never lost.
            const dosage = request.dosageInstruction?.[0];
            if (dosage) dosage.text = [dosage.text, `for ${line.duration}`].filter(Boolean).join(' ');
            this.warnings.push(`Duration kept as text (no coded quantity): ${line.medicine} — ${line.duration}`);
        }
        if (!isExportableMedicationRequest(request)) {
            this.warnings.push(`Prescription line omitted from export (structural check failed): ${line.medicine}`);
            return null;
        }
        return request;
    }

    /** Chronic conditions from the patient's problem list, in input order. */
    problemList(): Reference[] {
        const refs: Reference[] = [];
        (this.input.conditions || []).forEach((condition, index) => {
            if (!condition.name?.trim()) return;
            refs.push(this.condition(condition.name, `condition-${index}`, {
                icd10: condition.code, status: condition.status, category: 'problem-list-item', onset: condition.onsetDate
            }));
        });
        return refs;
    }

    activeAllergies(): Reference[] {
        const refs: Reference[] = [];
        (this.input.allergies || []).forEach((allergy, index) => {
            if (!allergy.substance?.trim() || allergy.status === 'inactive') return;
            refs.push(this.allergy(allergy, `allergy-${index}`));
        });
        return refs;
    }

    /** The visit's diagnosis as an encounter-diagnosis Condition, linked from the Encounter. */
    diagnosis(): Reference | null {
        const text = this.input.encounter.diagnosis?.trim();
        if (!text) return null;
        const type = String(this.input.encounter.diagnosisType || '').toLowerCase();
        const ref = this.condition(text, 'diagnosis', { status: 'active', category: 'encounter-diagnosis' });
        const encounter = this.entries.find((entry) => entry.resource.resourceType === 'Encounter')!.resource as Encounter;
        encounter.diagnosis = [{
            condition: ref,
            use: type.startsWith('prov')
                ? { coding: [{ system: SNOMED, code: '148006', display: 'Preliminary diagnosis' }] }
                : { coding: [{ system: SNOMED, code: '39154008', display: 'Clinical diagnosis' }] }
        }];
        return ref;
    }
}

function section(
    plan: { title: string; code: string; display: string; system?: string },
    entries: Reference[],
    lines: string[] = [],
    withType = false
): CompositionSection | null {
    const text = narrative(lines);
    if (entries.length === 0 && !text) return null;
    const out: CompositionSection = {
        title: plan.title,
        code: { coding: [{ system: plan.system ?? SNOMED, code: plan.code, display: plan.display }] }
    };
    if (text) out.text = text;
    if (entries.length > 0) out.entry = entries.map((entry) => (withType ? { ...entry } : { reference: entry.reference }));
    return out;
}

function diagnosisLine(input: EncounterExportInput): string[] {
    const { diagnosis, diagnosisType } = input.encounter;
    return diagnosis ? [`Diagnosis: ${diagnosis}${diagnosisType ? ` (${diagnosisType})` : ''}`] : [];
}

/** ABDM OPConsultRecord document bundle for one finished encounter. */
export function buildOpConsultRecord(input: EncounterExportInput, date?: string): ExportResult {
    const at = toFhirDateTime(date || input.encounter.date);
    const doc = new DocumentBuilder(input, at, 'op-consult');
    const complaints: Reference[] = [];
    if (input.encounter.symptoms?.trim()) {
        complaints.push(doc.condition(input.encounter.symptoms.trim(), 'complaint', { status: 'active' }));
    }
    const diagnosis = doc.diagnosis();
    if (diagnosis) complaints.push(diagnosis);
    const vitals = doc.vitals(input.vitals);
    const examination = doc.examination();
    const allergies = doc.activeAllergies();
    const history = doc.problemList();
    const medications = doc.medicationRequests();

    const [chief, exam, allergy, medical, meds] = OP_CONSULT_SECTIONS;
    const sections = [
        section(chief, complaints, [
            ...(input.encounter.symptoms ? [`Complaints: ${input.encounter.symptoms}`] : []),
            ...diagnosisLine(input)
        ]),
        section(exam, [...vitals, ...examination], input.encounter.examinationNotes ? [`Examination: ${input.encounter.examinationNotes}`] : []),
        section(allergy, allergies),
        section(medical, history),
        section(meds, medications)
    ].filter((s): s is CompositionSection => !!s);
    // The profile needs one section; a visit with nothing recorded says so.
    if (sections.length === 0) sections.push(section(chief, [], ['No clinical details were recorded for this visit.'])!);

    const composition = doc.composition(
        DOCUMENT_TYPE.OPConsultRecord, NRCES_PROFILE.OPConsultRecord, `OP Consultation - ${input.patient.name}`, sections
    );
    return { bundle: doc.bundle(composition), warnings: doc.warnings };
}

/**
 * ABDM PrescriptionRecord document bundle: the visit's prescription lines
 * that pass the export gate. Null when none do, since the profile's single
 * section needs at least one entry.
 */
export function buildPrescriptionRecord(input: EncounterExportInput, date?: string): PrescriptionExportResult {
    const at = toFhirDateTime(date || input.encounter.date);
    const doc = new DocumentBuilder(input, at, 'prescription');
    const medications = doc.medicationRequests();
    if (medications.length === 0) {
        return { bundle: null, warnings: [...doc.warnings, 'No prescription line could be exported, so there is no prescription record.'] };
    }
    const type = DOCUMENT_TYPE.PrescriptionRecord;
    const composition = doc.composition(type, NRCES_PROFILE.PrescriptionRecord, 'Prescription record', [
        section({ title: 'Prescription record', code: type.code, display: type.display }, medications, [], true)!
    ]);
    return { bundle: doc.bundle(composition), warnings: doc.warnings };
}

/** HL7 IPS patient-summary document bundle for one finished encounter. */
export function buildIpsDocument(input: EncounterExportInput, date?: string): ExportResult {
    const at = toFhirDateTime(date || input.encounter.date);
    const doc = new DocumentBuilder(input, at, 'ips');
    const diagnosis = doc.diagnosis();
    const medications = doc.medicationRequests();
    const allergies = doc.activeAllergies();
    const problems = [...doc.problemList(), ...(diagnosis ? [diagnosis] : [])];
    const vitals = doc.vitals(input.vitals);
    const loinc = (index: number) => ({ title: IPS_SECTIONS[index]!.title, code: IPS_SECTIONS[index]!.code, display: IPS_SECTIONS[index]!.title, system: LOINC });
    const none = 'No information available.';
    // IPS requires its medication, allergy and problem sections even when
    // empty; they then say so in their narrative.
    const sections = [
        section(loinc(0), medications, medications.length ? [] : [none]),
        section(loinc(1), allergies, allergies.length ? [] : [none]),
        section(loinc(2), problems, diagnosisLine(input).length ? diagnosisLine(input) : problems.length ? [] : [none]),
        section(loinc(3), vitals)
    ].filter((s): s is CompositionSection => !!s);
    const composition = doc.composition(
        { system: LOINC, code: '60591-5', display: 'Patient summary Document' }, '', `Patient Summary - ${input.patient.name}`, sections
    );
    return { bundle: doc.bundle(composition), warnings: doc.warnings };
}
