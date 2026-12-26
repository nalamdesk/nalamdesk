/**
 * Features that wait on an outside approval. A release is built without them
 * (scripts/check-release-addresses.js stamps build-identity.json); developer
 * and test builds, which have no stamp or a true one, keep them.
 *
 * ABDM: NalamDesk is not yet approved for production ABDM.
 */
export function abdmInThisBuild(identity: { abdm?: boolean } | null | undefined): boolean {
    return identity?.abdm !== false;
}

export const ABDM_NOT_AVAILABLE = 'ABDM is not available in this version of NalamDesk.';

/**
 * A method that reaches or serves ABDM, which a build without ABDM refuses.
 * `abdmGetConfig` still answers: it is how the screens learn what to show.
 */
export function isAbdmMethod(method: string): boolean {
    return method !== 'abdmGetConfig' && (method.startsWith('abdm') || method === 'findPatientByAbha');
}
