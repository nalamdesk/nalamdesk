/**
 * Single catalog of data-plane actions for role management UI and policy
 * tooling. Transport allowlists (server) and handler registration (main)
 * stay authoritative for what exists; this catalog is the human-facing
 * grouping used when admins compose custom roles. Destructive and secret
 * actions are flagged so the UI can warn, never to hide them.
 */

export interface CatalogGroup {
    label: string;
    methods: string[];
}

export const BUILTIN_ROLES = ['admin', 'doctor', 'nurse', 'receptionist'] as const;

/** Organisation administration (#214): facilities, departments, per-facility roles. */
export const FACILITY_ADMIN_METHODS = [
    'getFacilityAdmin', 'saveFacility', 'setFacilityActive',
    'saveDepartment', 'setDepartmentActive',
    'grantFacilityRole', 'revokeFacilityRole', 'setOrgAdmin'
] as const;

/**
 * Methods whose effect reaches every facility: staff accounts, role
 * definitions, per-user overrides and the organisation's audit trail. Only
 * admins (always organisation admins) may call them; a custom role or a
 * per-user override can never grant them.
 */
export const ORG_ADMIN_ONLY_METHODS: ReadonlySet<string> = new Set([
    'getUsers', 'saveUser', 'deleteUser', 'purgeUser',
    'saveRole', 'deleteRole', 'saveUserOverride', 'deleteUserOverride',
    'getAuditLogs'
]);

/**
 * Methods that only ever touch the caller's own rows. Anyone holding a known
 * role may call them.
 */
export const OWN_METHODS = ['getMyNotifications', 'markNotificationsRead'];

export const METHOD_CATALOG: CatalogGroup[] = [
    {
        label: 'Queue & triage',
        methods: [
            'getQueue', 'addToQueue', 'removeFromQueue', 'updateQueueStatus',
            'updateQueueStatusByPatientId', 'reassessQueueTriage', 'getQueueTriageHistory',
            'getQueueBoard', 'getQueueHistory'
        ]
    },
    {
        label: 'Patients & visits',
        methods: [
            'getPatients', 'getPatientById', 'savePatient', 'deletePatient',
            'findDuplicateCandidates', 'previewPatientMerge', 'mergePatients', 'unmergePatients',
            'getIdentifiers', 'saveIdentifier', 'deleteIdentifier',
            'getInvoice', 'getVisitInvoices', 'getBillingVisits', 'createInvoice', 'recordPayment', 'refundPayment', 'voidInvoice',
    'getDailyClose',
    'getIdentifiers', 'saveIdentifier', 'deleteIdentifier',
    'archivePatient', 'unarchivePatient', 'getArchivedPatients', 'markVisitEnteredInError', 'purgeUser',
            'getVisits', 'getAllVisits', 'saveVisit', 'deleteVisit',
            'getVisitPrescriptions', 'cancelPrescription', 'recordPrescriptionPrint',
            'getDashboardStats', 'getDoctors', 'getAppointments', 'getAppointmentsByPatient', 'saveAppointment', 'transitionAppointment', 'getAppointmentHistory', 'getAppointmentByVisit', 'detectConflicts', 'checkInAppointment', 'fulfillAppointment',
            'updateAppointmentRequestStatus', 'getAppointmentRequests',
            'getFollowUps', 'closeFollowUp',
            'getLabOrders', 'saveLabResults', 'cancelLabOrder', 'markLabResultsEnteredInError'
        ]
    },
    {
        label: 'Pharmacy stock',
        methods: ['getStock', 'receiveStock', 'adjustStock', 'setReorderLevel', 'getDispensePlan', 'dispenseVisit']
    },
    {
        label: 'Consultations',
        methods: [
            'beginConsultation', 'beginNextConsultation', 'completeConsultation',
            'postponeConsultation', 'resumeConsultation', 'getActiveConsultation',
            'saveConsultationProgress'
        ]
    },
    {
        label: 'Vitals',
        methods: ['getVitals', 'saveVitals', 'getEncounterVitals', 'getVitalsHistory']
    },
    {
        label: 'Clinical safety records',
        methods: [
            'getAllergies', 'saveAllergy', 'deleteAllergy',
            'getConditions', 'saveCondition', 'deleteCondition',
            'getMedications', 'saveMedication', 'deleteMedication',
            'getPatientSafetyContext', 'searchConditions', 'searchMedicines',
            'createCondition', 'createMedicine', 'getConditionMedPresets',
            'listConditions', 'listMedicines', 'updateCondition', 'updateMedicine',
            'retireCondition', 'retireMedicine', 'replaceConditionMedPresets'
        ]
    },
    {
        label: 'ABDM intake & records',
        methods: [
            'abdmAbhaLookup', 'abdmAbhaRequestOtp', 'abdmAbhaConfirmOtp',
            'abdmAbhaRequestLoginOtp', 'abdmAbhaConfirmLoginOtp', 'abdmAbhaCard',
            'abdmAbhaContactOtp', 'abdmAbhaVerifyContact', 'abdmAbhaSuggest', 'abdmAbhaSetAddress', 'abdmAbhaFindByMobile', 'abdmAbhaFoundOtp',
            'abdmLinkAbha', 'findPatientByAbha', 'abdmGetShareTokens',
            'abdmAcceptShareToken', 'abdmAcceptShareTokenAndCheckIn',
            'abdmGetInbox', 'abdmAckInbox', 'abdmGetConfig',
            'abdmHiuGetPublicKey', 'abdmHiuRequestConsent', 'abdmHiuGetConsents',
            'abdmHiuFetchRecords', 'abdmHiuGetExternalRecords', 'abdmHiuClearExternalRecords',
            'abdmHiuImportMedication', 'abdmTransferBundle', 'abdmHipLinkVisit'
        ]
    },
    {
        label: 'System & session',
        methods: ['getPublicSettings', 'getPermissions', ...OWN_METHODS]
    },
    {
        label: 'Administration (admin-only recommended)',
        methods: [
            'getUsers', 'saveUser', 'deleteUser', 'getAllRoles',
            'saveRole', 'deleteRole',
            'getDemoSeedState', 'seedDemoData', 'clearDemoData',
            'getSettings', 'saveSettings', 'getAuditLogs',
            'getUserOverrides', 'saveUserOverride', 'deleteUserOverride',
            'abdmSaveConfig', 'abdmTestConnectivity', 'abdmSimulateShare',
            ...FACILITY_ADMIN_METHODS
        ]
    }
];

/** Flat set of every catalogued action, for validation. */
export const ALL_CATALOGUED_ACTIONS: ReadonlySet<string> = new Set(
    METHOD_CATALOG.flatMap((group) => group.methods)
);

/**
 * Actions whose Electron handlers enforce an immutable role-string check
 * AFTER the Cedar gate (clinical mutations, consultations, admin tools).
 * Granting one to a custom role or via override passes Cedar but is still
 * rejected in the packaged client, while the LAN policy-only path would
 * allow it. Keep them out of both pickers until the handlers consult Cedar
 * instead of role strings (open follow-up: custom roles cannot hold
 * clinical-mutation rights until then).
 */
export const HANDLER_GATED_ACTIONS: ReadonlySet<string> = new Set([
    'savePatient', 'deletePatient',
    'saveVisit', 'deleteVisit',
    'getVisitPrescriptions', 'cancelPrescription', 'recordPrescriptionPrint',
    'beginConsultation', 'beginNextConsultation', 'completeConsultation',
    'postponeConsultation', 'resumeConsultation', 'getActiveConsultation',
    'saveConsultationProgress',
    'saveAllergy', 'deleteAllergy',
    'saveCondition', 'deleteCondition',
    'saveMedication', 'deleteMedication',
    'previewPatientMerge', 'mergePatients', 'unmergePatients',
    'getInvoice', 'getVisitInvoices', 'getBillingVisits', 'createInvoice', 'recordPayment', 'refundPayment', 'voidInvoice',
    'getDailyClose',
    'archivePatient', 'unarchivePatient', 'getArchivedPatients', 'markVisitEnteredInError', 'purgeUser',
    'getIdentifiers', 'saveIdentifier', 'deleteIdentifier',
    'transitionAppointment', 'getAppointmentHistory', 'getAppointmentByVisit', 'detectConflicts', 'checkInAppointment', 'fulfillAppointment',
    'abdmAckInbox', 'abdmTransferBundle',
    'getUsers', 'saveUser', 'deleteUser', 'getAllRoles',
    'saveRole', 'deleteRole',
    'getDemoSeedState', 'seedDemoData', 'clearDemoData',
    'getUserOverrides', 'saveUserOverride', 'deleteUserOverride',
    'saveSettings', 'abdmSaveConfig',
    'abdmTestConnectivity', 'abdmSimulateShare',
    // Organisation admins only, checked in the data layer (#214).
    ...FACILITY_ADMIN_METHODS
]);

export interface RoleTemplate {
    name: string;
    description: string;
    permissions: string[];
}

/** Predefined permission sets an admin can start a custom role from. */
export const ROLE_TEMPLATES: RoleTemplate[] = [
    {
        name: 'Front Desk',
        description: 'Reception work: intake, queue, appointments, vitals reads.',
        // savePatient excluded: its Electron handler admits only
        // doctor/receptionist/admin role strings, so a custom role grant
        // would pass Cedar yet still be rejected (see HANDLER_GATED_ACTIONS).
        permissions: [
            'getPatients', 'findDuplicateCandidates', 'getQueue', 'getQueueBoard', 'getQueueHistory', 'addToQueue', 'removeFromQueue',
            'updateQueueStatus', 'updateQueueStatusByPatientId', 'getPublicSettings',
            'getDashboardStats', 'getAppointments', 'saveAppointment', 'getVisits',
            'getFollowUps', 'closeFollowUp',
            'getVitals', 'getVitalsHistory', 'getEncounterVitals',
            'abdmAbhaLookup', 'abdmGetShareTokens', 'abdmAcceptShareToken',
            'abdmGetInbox'
        ]
    },
    {
        name: 'Clinical Observer',
        description: 'Read-only clinical access for auditors and trainees. No mutations.',
        permissions: [
            'getPatients', 'getPatientById', 'getVisits', 'getAllVisits',
            'getQueue', 'getQueueBoard', 'getQueueHistory', 'getVitals', 'getVitalsHistory', 'getEncounterVitals',
            'getAllergies', 'getConditions', 'getMedications', 'getPatientSafetyContext',
            'getDashboardStats', 'getDoctors', 'getPublicSettings',
            'searchConditions', 'searchMedicines', 'listConditions', 'listMedicines',
            'abdmHiuGetExternalRecords'
        ]
    },
    {
        name: 'Triage Nurse',
        description: 'Nurse desk: vitals, triage, queue monitoring with reassessment.',
        permissions: [
            'getPatients', 'getQueue', 'getQueueBoard', 'updateQueueStatus', 'reassessQueueTriage',
            'getQueueTriageHistory', 'getVitals', 'saveVitals', 'getVitalsHistory',
            'getEncounterVitals', 'getAllergies', 'getConditions', 'getMedications',
            'getPatientSafetyContext', 'getDashboardStats', 'getVisits', 'getPublicSettings',
            'abdmGetInbox'
        ]
    },
    {
        name: 'Blank Role',
        description: 'Start empty and pick individual actions.',
        permissions: []
    }
];

/**
 * The methods a signed-in person may ask for, over the network or on a sealed
 * device; the conformance spec pins allow/deny per role.
 */
export const ALLOWED_IPC_METHODS = [
    'getQueue', 'getQueueBoard', 'getQueueHistory', 'addToQueue', 'reassessQueueTriage', 'getQueueTriageHistory', 'updateQueueStatus', 'updateQueueStatusByPatientId', 'removeFromQueue',
    'getAuditLogs',
    'getAppointmentRequests', 'updateAppointmentRequestStatus',
    'getAppointments', 'getAppointmentsByPatient', 'saveAppointment', 'transitionAppointment', 'getAppointmentHistory', 'getAppointmentByVisit', 'detectConflicts', 'checkInAppointment', 'fulfillAppointment',
    'getPermissions',
    'getDashboardStats',
    'getPatients', 'getPatientById', 'savePatient', 'deletePatient',
    'findDuplicateCandidates', 'previewPatientMerge', 'mergePatients', 'unmergePatients',
    'getInvoice', 'getVisitInvoices', 'getBillingVisits', 'createInvoice', 'recordPayment', 'refundPayment', 'voidInvoice',
    'getDailyClose', 'getPracticeReport',
    'getFollowUps', 'closeFollowUp',
    'getLabOrders', 'saveLabResults', 'cancelLabOrder', 'markLabResultsEnteredInError',
    'getStock', 'receiveStock', 'adjustStock', 'setReorderLevel', 'getDispensePlan', 'dispenseVisit',
    'getVisits', 'getAllVisits', 'saveVisit', 'deleteVisit',
    'getVisitPrescriptions', 'cancelPrescription', 'recordPrescriptionPrint',
    'beginConsultation', 'getActiveConsultation', 'saveConsultationProgress',
    'completeConsultation', 'postponeConsultation', 'resumeConsultation', 'beginNextConsultation',
    'getVitals', 'saveVitals', 'getEncounterVitals', 'getVitalsHistory',
    'getAllergies', 'saveAllergy', 'deleteAllergy',
    'getConditions', 'saveCondition', 'deleteCondition',
    'getMedications', 'saveMedication', 'deleteMedication',
    'getPatientSafetyContext',
    'abdmGetShareTokens', 'findPatientByAbha', 'abdmAcceptShareToken',
    'abdmAcceptShareTokenAndCheckIn', 'abdmGetInbox', 'abdmAckInbox', 'abdmTransferBundle',
    'abdmGetConfig', 'abdmSaveConfig', 'abdmTestConnectivity',
    'abdmSimulateShare', 'abdmAbhaLookup', 'abdmAbhaRequestOtp',
    'abdmAbhaConfirmOtp', 'abdmAbhaRequestLoginOtp', 'abdmAbhaConfirmLoginOtp',
    'abdmAbhaContactOtp', 'abdmAbhaVerifyContact', 'abdmAbhaSuggest', 'abdmAbhaSetAddress', 'abdmAbhaFindByMobile', 'abdmAbhaFoundOtp',
    'abdmAbhaCard', 'abdmLinkAbha', 'abdmHiuGetPublicKey', 'abdmHiuRequestConsent',
    'abdmHiuGetConsents', 'abdmHiuFetchRecords', 'abdmHiuGetExternalRecords',
    'abdmHiuClearExternalRecords', 'abdmHiuImportMedication', 'abdmHipLinkVisit',
    'getUserOverrides', 'saveUserOverride', 'deleteUserOverride',
    'getSettings', 'getPublicSettings', 'saveSettings',
    'getDoctors', ...OWN_METHODS,
    'getUsers', 'saveUser', 'deleteUser', 'updateUserPassword', 'getAllRoles',
    ...FACILITY_ADMIN_METHODS,
    'saveRole', 'deleteRole', 'getDemoSeedState', 'seedDemoData', 'clearDemoData',
    'archivePatient', 'unarchivePatient', 'getArchivedPatients', 'markVisitEnteredInError', 'purgeUser',
    'getIdentifiers', 'saveIdentifier', 'deleteIdentifier',
    'searchConditions', 'searchMedicines', 'createCondition', 'createMedicine',
    'getConditionMedPresets', 'listConditions', 'listMedicines',
    'updateCondition', 'updateMedicine', 'retireCondition', 'retireMedicine',
    'replaceConditionMedPresets'
];
