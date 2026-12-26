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

/** An installed app can be switched to sealed records only if it was built to: a test build. */
export function sealedInThisBuild(identity: { sealed?: boolean; publicRelease?: boolean } | null | undefined): boolean {
    return identity?.sealed === true && identity.publicRelease !== true;
}

export const ABDM_NOT_AVAILABLE = 'ABDM is not available in this version of NalamDesk.';

/**
 * A method that reaches or serves ABDM, which a build without ABDM refuses.
 * `abdmGetConfig` still answers: it is how the screens learn what to show.
 */
export function isAbdmMethod(method: string): boolean {
    return method !== 'abdmGetConfig' && (method.startsWith('abdm') || method === 'findPatientByAbha');
}

export interface CloudOffered {
    /** Settings offers to pair with NalamDesk Cloud. */
    pairing: boolean;
    /** Online Booking is in the menu. */
    booking: boolean;
}

/**
 * A release offers pairing only with a relay it can reach, and online booking
 * only with that and a booking address. Until those are set up for production
 * a release has neither (a sandbox address is never stamped into one).
 * Developer and test builds offer both.
 */
export function cloudOffered(
    identity: { publicRelease?: boolean } | null | undefined,
    url: (audience: 'relay' | 'booking') => string | null
): CloudOffered {
    if (identity?.publicRelease !== true) return { pairing: true, booking: true };
    const pairing = !!url('relay');
    return { pairing, booking: pairing && !!url('booking') };
}
