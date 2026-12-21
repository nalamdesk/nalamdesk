import type { EncounterExportInput } from './serializer';

/**
 * Sample visits for the export tests and the NRCeS validation script
 * (scripts/validate-fhir.mts). Made-up people and numbers only.
 */
export const FHIR_FIXTURES: Record<string, EncounterExportInput> = {
    // Everything filled in, registry IDs configured.
    full: {
        patient: {
            id: 1, name: 'Asha Worker', mobile: '9876543210', age: 34,
            gender: 'Female', dob: '1992-03-04', address: '12 Main Road', abhaAddress: 'asha@sbx'
        },
        practitioner: { id: 10, name: 'Dr. Smith', licenseNumber: 'MED-12345', specialty: 'General', registryId: '71-0000-0000-0001' },
        clinic: { name: 'Nalam Clinic', address: 'Chennai', registryId: 'IN3310000001' },
        encounter: {
            id: 7, date: '2026-09-20T10:00:00.000Z', diagnosis: 'Acute pharyngitis', diagnosisType: 'Provisional',
            symptoms: 'Sore throat for 2 days', examinationNotes: 'Throat congested', careContextRef: 'visit-7'
        },
        prescriptions: [
            { medicine: 'Amoxicillin 500mg', dosage: '500mg', route: 'Oral', frequency: '1-0-1', duration: '3 days', instruction: 'After Food' },
            { medicine: 'Paracetamol', dosage: '500mg', route: 'Oral', frequency: 'SOS', duration: '3-4 days' },
            { medicine: 'Cetirizine', dosage: '10mg', route: 'Oral', frequency: '0-0-1', duration: '2 weeks' }
        ],
        allergies: [
            { substance: 'Penicillin', criticality: 'high', severity: 'severe', reaction: 'Rash', status: 'active' },
            { substance: 'Dust', status: 'inactive' }
        ],
        conditions: [
            { name: 'Type 2 Diabetes', code: 'E11.9', status: 'active', onsetDate: '2020-01-01' },
            { name: 'Asthma', status: 'remission' }
        ],
        vitals: {
            systolic_bp: 120, diastolic_bp: 80, pulse: 72, temperature: 98.6,
            temperatureUnits: '°F', spo2: 98, weight: 62, weightUnits: 'kg', height: 160
        }
    },
    // A walk-in with only the essentials: no registry IDs, nothing clinical recorded.
    minimal: {
        patient: { id: 2, name: 'Ravi Kumar' },
        practitioner: { id: 3, name: 'Dr. Kannan' },
        clinic: { name: 'Village Clinic' },
        encounter: { id: 9, date: '2026-09-21 10:00:00' }
    },
    // Metric-other units, a confirmed diagnosis and a single vital.
    celsius: {
        patient: { id: 4, name: 'Meena', gender: 'Other', mobile: '9000000000' },
        practitioner: { id: 5, name: 'Dr. Rao', licenseNumber: 'TN-555' },
        clinic: { name: 'Town Clinic', address: 'Madurai' },
        encounter: { id: 11, date: '2026-10-01T04:30:00.000Z', diagnosis: 'Viral fever', diagnosisType: 'Final', examinationNotes: 'Mild dehydration' },
        prescriptions: [{ medicine: 'ORS', dosage: '1 sachet', route: 'Oral', frequency: '1-1-1', duration: '5 days' }],
        vitals: { temperature: 38.4, temperatureUnits: '°C', weight: 140, weightUnits: 'lb' }
    }
};
