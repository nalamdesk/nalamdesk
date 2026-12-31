/**
 * Maps renderer IPC payloads onto DatabaseService arguments.
 * Electron handlers (`main.ts`) and the HTTP `/api/ipc` wrapper must stay in lockstep.
 *
 * Renderer `DataService.invoke(method, ...args)` sends `args` as an array. Queue
 * commands pass a single object (or an id); DatabaseService expects unpacked
 * scalars plus the authenticated user id.
 */
import { runWithContext, type RequestContext } from './request-context';

function payloadObject(value: unknown): Record<string, unknown> {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
        return value as Record<string, unknown>;
    }
    return {};
}

const ENCOUNTER_METHODS = new Set([
    'beginConsultation',
    'getActiveConsultation',
    'saveConsultationProgress',
    'completeConsultation',
    'postponeConsultation',
    'resumeConsultation',
    'beginNextConsultation'
]);

export function resolveDbMethodArgs(method: string, args: unknown[], actingUserId: number): unknown[] {
    switch (method) {
        case 'addToQueue': {
            const payload = payloadObject(args[0]);
            if (payload['urgency'] != null || payload['triage_notes'] != null || payload['notes'] != null) {
                // Pass the object through so addToQueue derives a matching
                // numeric priority from an urgency-only request.
                return [payload['patientId'], { priority: payload['priority'], urgency: payload['urgency'], triage_notes: payload['triage_notes'] ?? payload['notes'] }, actingUserId];
            }
            return [payload['patientId'], payload['priority'], actingUserId];
        }
        case 'reassessQueueTriage': {
            const payload = payloadObject(args[0]);
            return [payload['queueId'] ?? args[0], payload['urgency'] ?? args[1], payload['reason'] ?? args[2], actingUserId];
        }
        case 'saveAllergy':
        case 'saveCondition':
        case 'saveMedication':
            return [args[0], actingUserId];
        case 'deleteAllergy':
        case 'deleteCondition':
        case 'deleteMedication': {
            // Scalar id (legacy callers) or { id, reason } (reason dialogs).
            const payload = payloadObject(args[0]);
            const hasShape = payload['id'] != null || payload['reason'] != null;
            return hasShape
                ? [payload['id'] ?? args[0], actingUserId, String(payload['reason'] || '')]
                : [args[0], actingUserId, ''];
        }
        case 'updateQueueStatus': {
            const payload = payloadObject(args[0]);
            return [payload['id'], payload['status'], actingUserId];
        }
        case 'updateQueueStatusByPatientId': {
            const payload = payloadObject(args[0]);
            return [payload['patientId'], payload['status'], actingUserId];
        }
        case 'removeFromQueue': {
            const payload = payloadObject(args[0]);
            const hasShape = payload['id'] != null || payload['reason'] != null;
            return hasShape
                ? [payload['id'] ?? args[0], actingUserId, String(payload['reason'] || '')]
                : [args[0], actingUserId, ''];
        }
        case 'transitionAppointment': {
            const payload = payloadObject(args[0]);
            // actorId travels positionally from the session, never from the
            // payload: there is no input field to forge.
            return [Number(payload['id'] ?? args[0]), String(payload['to'] || ''),
                { reason: payload['reason'], date: payload['date'], time: payload['time'] }, actingUserId];
        }
        case 'getAppointmentHistory':
        case 'getAppointmentByVisit':
        case 'getAppointmentsByPatient':
        case 'checkInAppointment': {
            return [Number(payloadObject(args[0])['id'] ?? payloadObject(args[0])['patientId'] ?? args[0]), actingUserId];
        }
        case 'detectConflicts': {
            return [payloadObject(args[0])];
        }
        case 'fulfillAppointment': {
            const payload = payloadObject(args[0]);
            return [Number(payload['id'] ?? args[0]), Number(payload['visitId']), actingUserId];
        }
        case 'abdmAcceptShareToken': {
            const payload = payloadObject(args[0]);
            return [payload, actingUserId];
        }
        case 'abdmAcceptShareTokenAndCheckIn': {
            const payload = payloadObject(args[0]);
            return [payload['tokenId'] ?? payload['id'], actingUserId];
        }
        case 'abdmAckInbox': {
            const payload = payloadObject(args[0]);
            return [payload['id'], actingUserId];
        }
        case 'saveVitals':
            return [args[0], actingUserId];
        case 'saveRole': {
            const payload = payloadObject(args[0]);
            return [payload['name'], payload['permissions'], actingUserId];
        }
        case 'deleteRole': {
            const payload = payloadObject(args[0]);
            return [payload['name'] ?? args[0], actingUserId];
        }
        case 'saveUserOverride': {
            return [payloadObject(args[0]), actingUserId];
        }
        case 'deleteUserOverride': {
            const payload = payloadObject(args[0]);
            return [Number(payload['userId'] ?? args[0]), String(payload['action'] ?? args[1] ?? ''), actingUserId];
        }
        case 'getUserOverrides': {
            const payload = payloadObject(args[0]);
            return [Number(payload['userId'] ?? args[0])];
        }
        case 'getFacilityAdmin':
            return [actingUserId];
        case 'saveFacility':
        case 'setFacilityActive':
        case 'saveDepartment':
        case 'setDepartmentActive':
        case 'grantFacilityRole':
        case 'revokeFacilityRole':
        case 'setOrgAdmin':
            return [args[0], actingUserId];
        case 'seedDemoData':
        case 'clearDemoData':
            return [actingUserId];
        case 'previewPatientMerge': {
            return [payloadObject(args[0])];
        }
        case 'mergePatients': {
            return [payloadObject(args[0]), actingUserId];
        }
        case 'unmergePatients': {
            const payload = payloadObject(args[0]);
            return [Number(payload['duplicateId'] ?? args[0]), actingUserId];
        }
        case 'getInvoice': {
            return [Number(payloadObject(args[0])['invoiceId'] ?? args[0])];
        }
        case 'saveVisit': {
            return [payloadObject(args[0]), actingUserId];
        }
        case 'getVisitPrescriptions': {
            return [Number(payloadObject(args[0])['visitId'] ?? args[0])];
        }
        case 'cancelPrescription':
        case 'recordPrescriptionPrint': {
            return [payloadObject(args[0]), actingUserId];
        }
        case 'getVisitInvoices': {
            return [Number(payloadObject(args[0])['visitId'] ?? args[0])];
        }
        case 'getBillingVisits': {
            return [payloadObject(args[0])];
        }
        case 'createInvoice':
        case 'recordPayment':
        case 'refundPayment': {
            return [payloadObject(args[0]), actingUserId];
        }
        case 'voidInvoice': {
            const payload = payloadObject(args[0]);
            return [Number(payload['invoiceId'] ?? payload['id'] ?? args[0]), String(payload['reason'] ?? args[1] ?? ''), actingUserId];
        }
        case 'getPracticeReport': {
            const payload = payloadObject(args[0]);
            return [String(payload['from'] ?? ''), String(payload['to'] ?? '')];
        }
        case 'getStock': {
            return [];
        }
        case 'getDispensePlan': {
            const payload = payloadObject(args[0]);
            return [Number(payload['visitId'] ?? args[0])];
        }
        case 'receiveStock':
        case 'adjustStock':
        case 'dispenseVisit': {
            return [payloadObject(args[0]), actingUserId];
        }
        case 'setReorderLevel': {
            return [payloadObject(args[0])];
        }
        case 'getLabOrders': {
            const payload = payloadObject(args[0]);
            return [Number(payload['patientId'] ?? args[0])];
        }
        case 'saveLabResults':
        case 'cancelLabOrder':
        case 'markLabResultsEnteredInError': {
            return [payloadObject(args[0]), actingUserId];
        }
        // Whose notifications comes from the session, never from the page.
        case 'getMyNotifications':
            return [actingUserId];
        case 'markNotificationsRead':
            return [Number(payloadObject(args[0])['id']) || null, actingUserId];
        case 'getFollowUps': {
            const payload = payloadObject(args[0]);
            const through = payload['through'] ?? args[0];
            return [typeof through === 'string' ? through : undefined];
        }
        case 'closeFollowUp': {
            return [payloadObject(args[0]), actingUserId];
        }
        case 'getDailyClose': {
            const payload = payloadObject(args[0]);
            return [String(payload['date'] ?? args[0] ?? '')];
        }
        case 'archivePatient': {
            const payload = payloadObject(args[0]);
            return [payload['id'] ?? args[0], String(payload['reason'] || ''), actingUserId];
        }
        // Who is acting comes from the session, never from the page: it stops
        // people deactivating themselves and puts their name in the audit log.
        case 'saveUser':
            return [args[0], actingUserId];
        case 'deleteUser':
        case 'unarchivePatient':
        case 'purgeUser': {
            return [Number(payloadObject(args[0])['id'] ?? args[0]), actingUserId];
        }
        case 'markVisitEnteredInError': {
            const payload = payloadObject(args[0]);
            return [Number(payload['id'] ?? payload['visitId'] ?? args[0]), String(payload['reason'] || ''), actingUserId];
        }
        case 'getIdentifiers': {
            return [Number(payloadObject(args[0])['patientId'] ?? args[0])];
        }
        case 'saveIdentifier': {
            const payload = payloadObject(args[0]);
            return [Number(payload['patientId'] ?? args[0]), {
                system: payload['system'],
                typeCode: payload['typeCode'],
                value: payload['value'],
                isPrimary: payload['isPrimary']
            }, actingUserId];
        }
        case 'deleteIdentifier': {
            return [Number(payloadObject(args[0])['id'] ?? args[0]), actingUserId];
        }
        default:
            if (ENCOUNTER_METHODS.has(method)) {
                return [...args, actingUserId];
            }
            return args;
    }
}

/**
 * Calls a DatabaseService method for an acting user. Given a request
 * context, the call runs in that facility; given only a user id, it runs
 * in the fallback facility (the desktop session's, or facility 1).
 */
export function invokeDbMethod(
    db: object,
    method: string,
    args: unknown[],
    actor: number | RequestContext
): unknown {
    const fn = (db as Record<string, unknown>)[method];
    if (typeof fn !== 'function') {
        throw new Error(`Method not implemented: ${method}`);
    }
    const actingUserId = typeof actor === 'number' ? actor : actor.userId;
    const call = () => (fn as (...fnArgs: unknown[]) => unknown).apply(db, resolveDbMethodArgs(method, args, actingUserId));
    return typeof actor === 'number' ? call() : runWithContext(actor, call);
}
