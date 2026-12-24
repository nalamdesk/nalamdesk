/**
 * ABDM's identity calls (M1): the ABHA flows, the connection test and the demo
 * scan. The server runs them for its clients, and a sealed clinic's connector
 * runs them for the clinic's devices.
 */
import type { AbdmAbhaService } from '../../main/services/AbdmAbhaService';
import type { AbdmRelayService } from '../../main/services/AbdmRelayService';
import { serverUnit, type Unit } from '../../main/services/unit';
import { abhaConsentAuditDetail, assertAbhaConsent } from '../../shared/abha-consent';

export const ABDM_IDENTITY_METHODS: readonly string[] = [
    'abdmTestConnectivity', 'abdmSimulateShare', 'abdmAbhaLookup', 'abdmAbhaRequestOtp',
    'abdmAbhaConfirmOtp', 'abdmAbhaRequestLoginOtp', 'abdmAbhaConfirmLoginOtp',
    'abdmAbhaContactOtp', 'abdmAbhaVerifyContact', 'abdmAbhaSuggest', 'abdmAbhaSetAddress',
    'abdmAbhaFindByMobile', 'abdmAbhaFoundOtp', 'abdmAbhaCard'
];

export interface AbdmIdentityDeps {
    db: {
        receiveAbhaShare(payload: any, actingUserId?: number): any;
        logAudit(action: string, table: string, recordId: any, userId: any, details: string): unknown;
    };
    relay: AbdmRelayService;
    abha: AbdmAbhaService;
    /** Wraps each database step, where the store saves only when a step ends. */
    unit?: Unit;
}

export async function abdmIdentityMethod(method: string, payload: Record<string, any>, user: any, deps: AbdmIdentityDeps): Promise<unknown> {
    const { db, relay, abha } = deps;
    const unit = deps.unit ?? serverUnit;
    const contact = () => (payload['kind'] === 'email' ? 'email' : 'mobile');
    switch (method) {
        case 'abdmTestConnectivity':
            return relay.testConnectivity();
        case 'abdmSimulateShare': {
            if (!relay.isMockMode()) throw new Error('Demo scans are only available while the mock gateway is active.');
            const demo = Math.floor(1000 + Math.random() * 9000);
            return unit(() => db.receiveAbhaShare({
                name: 'Demo Patient', age: 34, gender: 'Female', mobile: '9876500000',
                abhaAddress: `demo.patient${demo}@sbx`, abhaName: 'Demo Patient'
            }, user?.id));
        }
        case 'abdmAbhaLookup':
            return abha.lookupAddress(payload['abhaAddress']);
        case 'abdmAbhaRequestOtp': {
            // Consent is checked and recorded against the patient before
            // the Aadhaar number goes anywhere (CRT_ABHA_102).
            const consent = assertAbhaConsent(payload['consent']);
            await unit(() => db.logAudit('ABHA_CONSENT', 'patients', Number(payload['patientId']) || null, user?.id ?? null, abhaConsentAuditDetail(consent, user)));
            return abha.requestEnrollmentOtp({ via: payload['via'], identifier: payload['identifier'], mobile: payload['mobile'], consent });
        }
        case 'abdmAbhaConfirmOtp':
            return abha.confirmEnrollmentOtp(payload['txnId'], payload['otp']);
        case 'abdmAbhaRequestLoginOtp':
            return abha.requestLoginOtp(payload['abhaAddress'], payload['via'] === 'aadhaar' ? 'aadhaar' : 'mobile');
        case 'abdmAbhaConfirmLoginOtp':
            return abha.verifyLoginOtp(payload['txnId'], payload['otp']);
        case 'abdmAbhaContactOtp':
            return abha.requestContactOtp(payload['txnId'], contact(), payload['value']);
        case 'abdmAbhaVerifyContact':
            return abha.verifyContactOtp(payload['txnId'], contact(), payload['otp']);
        case 'abdmAbhaSuggest':
            return abha.suggestAbhaAddresses(payload['txnId']);
        case 'abdmAbhaSetAddress':
            return abha.setEnrolAbhaAddress(payload['txnId'], payload['abhaAddress'], payload['previous']);
        case 'abdmAbhaFindByMobile':
            return abha.findByMobile(payload['mobile']);
        case 'abdmAbhaFoundOtp':
            return abha.requestFoundOtp(payload['txnId'], Number(payload['index']));
        case 'abdmAbhaCard':
            return abha.getCard(payload['abhaAddress']);
        default:
            throw new Error(`Unknown ABDM method: ${method}`);
    }
}
