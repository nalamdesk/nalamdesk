/**
 * The check page's own link: the join code and the made-up device's signing
 * key, after the `#` so that neither is ever sent to the service. A real device
 * makes its own signing key; this shortcut is for made-up records only.
 */
import { fromBase64Url, toBase64Url } from '../../shared/sealed/bytes';

export interface CheckLink {
    device: string;
    signingKey: Uint8Array;
    ticket: string;
}

export const encodeCheckLink = ({ device, signingKey, ticket }: CheckLink) =>
    `${device}~${toBase64Url(signingKey)}~${ticket}`;

export function decodeCheckLink(fragment: string): CheckLink {
    const [device, key, ticket] = fragment.replace(/^#/, '').split('~');
    if (!device || !key || !ticket) throw new Error('Open the full link that was made for this device');
    return { device, signingKey: fromBase64Url(key), ticket };
}
