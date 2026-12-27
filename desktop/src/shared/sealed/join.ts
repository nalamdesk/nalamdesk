/**
 * How a new device is given the clinic's keys with no code to carry between the
 * two screens. Both show a number; an administrator compares them and presses
 * Allow. What the two devices tell each other passes through our service, so
 * the number has to be one the service cannot steer:
 *
 *     1. the new device sends its public keys and a commitment to a random value
 *     2. an approved device answers with its own random value
 *     3. only then does the new device reveal what it committed to
 *     4. both make the number from all of it
 *
 * A service that puts keys of its own in between gets one guess in 100 million
 * at a matching number, with nothing to try beforehand. That holds only while
 * each side takes the other's values once: a second value for either means
 * starting again.
 *
 * The join code then travels sealed to the new device and signed by the one
 * whose keys the number covered:
 *
 *     one-off public key (32) | nonce (12) | AES-256-GCM | Ed25519
 */
import { concatBytes, SealedError, sha256 } from './bytes';
import { DEVICE_KEY_BYTES, oneOffAgreement, receivingKeyOf, signingKeyOf } from './keys';

export const JOIN_NONCE_BYTES = 32;
export const COMMITMENT_BYTES = 32;

/** An organisation is found by 12 digits, given by the service. */
export const ORGANISATION_PATTERN = /^\d{12}$/;

/** The 12 digits in what someone typed; spaces and dashes are fine. */
export function readOrganisationId(typed: string): string {
    const digits = typed.replace(/[\s-]/g, '');
    if (!ORGANISATION_PATTERN.test(digits)) throw new SealedError('An Organisation ID is 12 digits');
    return digits;
}

/** One side of a join: a device's name and two public keys. */
export interface Party {
    device: string;
    publicKeys: Uint8Array;
}

const text = (value: string) => new TextEncoder().encode(value);

/** Names hold no line break and everything else is of one length, so no two sets of values give the same bytes. */
const sized = (value: Uint8Array, length: number) => {
    if (value.length !== length) throw new SealedError('This is not a request to join');
    return value;
};

export function joinCommitment({ device, publicKeys }: Party, nonce: Uint8Array): Promise<Uint8Array> {
    return sha256(concatBytes([text(`NalamDesk join commitment\n${device}\n`),
        sized(publicKeys, DEVICE_KEY_BYTES), sized(nonce, JOIN_NONCE_BYTES)]));
}

export interface JoinValues {
    clinic: string;
    joining: Party;
    approver: Party;
    joiningNonce: Uint8Array;
    approverNonce: Uint8Array;
}

/** Eight digits for two people to compare. */
export async function joinNumber({ clinic, joining, approver, joiningNonce, approverNonce }: JoinValues): Promise<string> {
    const digest = await sha256(concatBytes([
        text(`NalamDesk join number\n${clinic}\n${joining.device}\n${approver.device}\n`),
        sized(joining.publicKeys, DEVICE_KEY_BYTES), sized(approver.publicKeys, DEVICE_KEY_BYTES),
        sized(joiningNonce, JOIN_NONCE_BYTES), sized(approverNonce, JOIN_NONCE_BYTES)
    ]));
    const value = digest.subarray(0, 6).reduce((total, byte) => total * 256 + byte, 0) % 1e8;
    return String(value).padStart(8, '0').replace(/(\d{4})/, '$1 ');
}

const ONE_OFF = 32;
const NONCE = 12;
const TAG = 16;
const SIGNATURE = 64;

export interface JoinParties {
    clinic: string;
    /** The new device. */
    joining: Party;
    /** The device that allows it. */
    approver: Party;
}

const purpose = ({ clinic, joining, approver }: JoinParties) =>
    text(`NalamDesk join ticket\n${clinic}\n${joining.device}\n${approver.device}\n`);

async function ticketKey(secret: ArrayBuffer, oneOff: Uint8Array, parties: JoinParties) {
    const { subtle } = globalThis.crypto;
    const material = await subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
    const salt = concatBytes([oneOff, receivingKeyOf(parties.joining.publicKeys)]);
    return subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: purpose(parties) },
        material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

export async function sealJoinTicket(ticket: string, signingKey: CryptoKey, parties: JoinParties): Promise<Uint8Array> {
    const { subtle } = globalThis.crypto;
    const { oneOff, secret } = await oneOffAgreement(receivingKeyOf(parties.joining.publicKeys));
    const nonce = globalThis.crypto.getRandomValues(new Uint8Array(NONCE));
    const sealed = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: nonce },
        await ticketKey(secret, oneOff, parties), text(ticket)));
    const body = concatBytes([oneOff, nonce, sealed]);
    const signature = new Uint8Array(await subtle.sign('Ed25519', signingKey, concatBytes([purpose(parties), body])));
    return concatBytes([body, signature]);
}

/** Opens what `sealJoinTicket` made, if the approver named in `parties` signed it. */
export async function openJoinTicket(sealed: Uint8Array, boxKey: CryptoKey, parties: JoinParties): Promise<string> {
    const { subtle } = globalThis.crypto;
    const refused = () => new SealedError('What arrived for this device cannot be opened. Ask again.');
    if (sealed.length < ONE_OFF + NONCE + TAG + SIGNATURE) throw refused();
    const body = sealed.subarray(0, sealed.length - SIGNATURE);
    const signer = await subtle.importKey('raw', signingKeyOf(parties.approver.publicKeys), 'Ed25519', false, ['verify']);
    if (!await subtle.verify('Ed25519', signer, sealed.subarray(body.length), concatBytes([purpose(parties), body]))) throw refused();
    try {
        const oneOff = body.subarray(0, ONE_OFF);
        const theirs = await subtle.importKey('raw', oneOff, 'X25519', false, []);
        const secret = await subtle.deriveBits({ name: 'X25519', public: theirs }, boxKey, 256);
        const plain = await subtle.decrypt({ name: 'AES-GCM', iv: body.subarray(ONE_OFF, ONE_OFF + NONCE) },
            await ticketKey(secret, oneOff, parties), body.subarray(ONE_OFF + NONCE));
        return new TextDecoder().decode(plain);
    } catch {
        throw refused();
    }
}
