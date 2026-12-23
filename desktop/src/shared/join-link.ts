// A join link: what an admin sends a computer that is outside the clinic. It
// joins through the relay, where a short join code is too weak: the link
// carries the whole hash of the server's key, so a dishonest relay cannot
// prepare a matching one, and a one-time key that only this computer holds.
//
// Shared by the server and the clients; no Node-only imports.

export interface JoinLink {
    /** The clinic's name at its relay, `label.domain[:port]`. */
    host: string;
    /** SHA-256 of the public key the server uses through the relay, base64url. */
    serverKey: string;
    /** The one-time private key (a P-256 scalar), base64url. */
    oneTimeKey: string;
}

const PREFIX = 'nalamdesk://join/1/';
/** 32 bytes, base64url without padding. */
const BYTES32 = /^[\w-]{43}$/;
const HOST = /^(?=.{1,260}$)[a-z0-9-]+(\.[a-z0-9-]+)+(:\d{1,5})?$/;

export function formatJoinLink(link: JoinLink): string {
    return `${PREFIX}${link.host.toLowerCase()}/${link.serverKey}/${link.oneTimeKey}`;
}

/** The parts of a pasted link, or null when it is not a join link. */
export function parseJoinLink(input: string): JoinLink | null {
    const text = String(input ?? '').trim();
    if (!text.startsWith(PREFIX)) return null;
    const [host = '', serverKey = '', oneTimeKey = '', ...rest] = text.slice(PREFIX.length).split('/');
    if (rest.length || !HOST.test(host) || !BYTES32.test(serverKey) || !BYTES32.test(oneTimeKey)) return null;
    return { host, serverKey, oneTimeKey };
}
