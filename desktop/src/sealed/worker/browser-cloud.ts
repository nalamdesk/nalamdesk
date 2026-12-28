/**
 * ABDM and online booking from an open browser, with nothing installed. The
 * keys are in the organisation's records, so any approved device can do it,
 * and what needs a server of its own goes through the relay, already encrypted.
 */
import { clinicCloud, type ClinicCloud } from '../cloud/clinic-cloud';
import { outsideRecords, type OutsideFolder } from '../cloud/outside-records';
import { sharedKeys } from '../cloud/shared-keys';
import type { SealedDevice } from '../device/sealed-device';

/** Set by the build, from NALAMDESK_RELAY_URL and NALAMDESK_BOOKING_API_URL. */
declare const __CLOUD__: { relayUrl: string | null; bookingUrl: string | null; appVersion: string };

/** RSA-OAEP with SHA-1, as ABDM asks for Aadhaar and mobile numbers to be sent. */
export async function encryptForAbdm(value: string, publicKeyPem: string): Promise<string> {
    const der = Buffer.from(publicKeyPem.replace(/-----[^-]+-----|\s/g, ''), 'base64');
    const key = await crypto.subtle.importKey('spki', new Uint8Array(der), { name: 'RSA-OAEP', hash: 'SHA-1' }, false, ['encrypt']);
    const sealed = await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, key, new TextEncoder().encode(value));
    return Buffer.from(sealed).toString('base64');
}

/** The desktop app's own pages are not a web address, which the relay would refuse: there the clinic computer does it. */
const here = (): typeof __CLOUD__ => /^https?:$/.test(location.protocol) ? __CLOUD__ : { ...__CLOUD__, relayUrl: null, bookingUrl: null };

/** What the index of records from other hospitals is sealed for. */
const OUTSIDE = 'outside records';

/** Files on our service, which every approved device can change and our service cannot read. */
const serviceFolder = ({ files }: SealedDevice): OutsideFolder => ({
    read: (name) => files.file(name),
    write: (name, contents, over) => files.putFile(name, contents, over),
    remove: (name) => files.removeFile(name),
    olderThan: async (ms) => (await files.files()).filter((file) => file.ageMs > ms).map((file) => file.name)
});

export const browserCloud = (device: SealedDevice, options: { cloud?: typeof __CLOUD__; pollSeconds?: number; fetch?: typeof fetch } = {}): ClinicCloud =>
    clinicCloud(device, {
        role: 'browser',
        keyStore: sharedKeys,
        outside: outsideRecords({
            folder: serviceFolder(device), epoch: () => device.epoch, now: () => device.now(),
            seal: (plain) => device.sealFile(OUTSIDE, plain),
            open: (sealed) => device.openFile(OUTSIDE, sealed)
        }),
        encrypt: encryptForAbdm,
        doorbell: false,
        pollSeconds: options.pollSeconds,
        // A browser refuses its own `fetch` when it is called as another object's.
        cloud: { ...(options.cloud ?? here()), fetch: options.fetch ?? ((input, init) => fetch(input, init)) }
    });
