/**
 * How a facility's cloud keys are held while browsers do the cloud work: in
 * the organisation's encrypted records, so that every approved device can use
 * them and nobody else can. A browser has no keychain to wrap them with.
 */
import type { KeyWrapper } from '../../shared/sealed/connector';

/** Marks a key held this way, which a keychain's wrapping never starts with. */
const MARK = Buffer.from('nalamdesk-shared-key:', 'utf8');
const marked = (value: Buffer) => value.subarray(0, MARK.length).equals(MARK);

export const sharedKeys: KeyWrapper = {
    protect: (value) => Buffer.concat([MARK, value]),
    unprotect: (value) => {
        if (!marked(value)) throw new Error('This key is in a clinic computer\'s keychain');
        // A copy: the caller wipes what it is given.
        return Buffer.from(value.subarray(MARK.length));
    }
};

/** For the clinic computer: its own keychain, and the keys that browsers paired with before it was chosen. */
export const eitherKey = (keychain: KeyWrapper): KeyWrapper => ({
    protect: (value) => keychain.protect(value),
    unprotect: (value) => (marked(value) ? sharedKeys : keychain).unprotect(value)
});
