/** What staff see while this device is without the service. */
export function apartText({ cutOff, saves }: { cutOff: boolean; saves: number }): string {
    if (!cutOff) return '';
    if (!saves) return 'Working without internet.';
    return `Working without internet. ${saves === 1 ? '1 save is' : `${saves} saves are`} only on this device.`;
}

/** The names staff know the day's work by. */
const WORK: Readonly<Record<string, string>> = {
    savePatient: 'Patient details', saveIdentifier: 'Patient identifier', addToQueue: 'Added to the queue',
    removeFromQueue: 'Removed from the queue', updateQueueStatus: 'Queue status', updateQueueStatusByPatientId: 'Queue status',
    reassessQueueTriage: 'Triage', saveAppointment: 'Appointment', transitionAppointment: 'Appointment status',
    checkInAppointment: 'Appointment check-in', fulfillAppointment: 'Appointment done', saveVisit: 'Visit',
    beginConsultation: 'Consultation started', saveConsultationProgress: 'Consultation notes', completeConsultation: 'Consultation finished',
    postponeConsultation: 'Consultation postponed', resumeConsultation: 'Consultation resumed', beginNextConsultation: 'Next consultation',
    saveVitals: 'Vitals', saveAllergy: 'Allergy', saveCondition: 'Condition', saveMedication: 'Medication',
    createCondition: 'New diagnosis in the list', createMedicine: 'New medicine in the list', cancelPrescription: 'Prescription cancelled',
    recordPrescriptionPrint: 'Prescription printed', createInvoice: 'Bill', recordPayment: 'Payment', closeFollowUp: 'Follow-up',
    saveLabResults: 'Lab results'
};

export const workName = (method: string | null): string => (method && WORK[method]) || 'A save';

/** The records' own bookkeeping, which no one typed. */
const UNTYPED = new Set(['id', 'uuid', 'active', 'created_at', 'updated_at', 'dob_estimated', 'patient_id', 'patientId']);

/** What was entered, one line each, so that it can be entered again. */
export function entered(details: string | null): string[] {
    const lines: string[] = [];
    const walk = (name: string, value: unknown) => {
        if (value === null || value === undefined || value === '') return;
        if (Array.isArray(value)) value.forEach((one, i) => walk(`${name} ${i + 1}`, one));
        else if (typeof value === 'object') {
            for (const [key, one] of Object.entries(value)) {
                if (!UNTYPED.has(key)) walk(name ? `${name}, ${key}` : key, one);
            }
        }
        else lines.push(name ? `${name.replace(/_/g, ' ')}: ${value}` : String(value));
    };
    try {
        const args = JSON.parse(details || '[]');
        walk('', Array.isArray(args) && args.length === 1 ? args[0] : args);
    } catch {
        return [String(details)];
    }
    return lines;
}
