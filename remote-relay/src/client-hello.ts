// Reads the destination name from a visitor's TLS ClientHello, and nothing
// else: the relay never answers the handshake (RFC 8446 section 4.1.2,
// RFC 6066 section 3). Every byte here comes from a stranger, so each length
// is checked against what holds it, and the input has a hard size limit.

/** The most a ClientHello, with its record headers, may take. */
export const MAX_HELLO_BYTES = 16 * 1024;

const RECORD_HANDSHAKE = 22;
const HANDSHAKE_CLIENT_HELLO = 1;
const EXTENSION_SERVER_NAME = 0;
const NAME_TYPE_HOST = 0;
const MAX_RECORD_LENGTH = 16 * 1024;
/**
 * Clients send one or two. The parser starts over whenever bytes arrive, so
 * thousands of tiny records would cost it far more than they cost the sender.
 */
export const MAX_RECORDS = 16;

export type ClientHello =
    /** Not all here yet: read more and try again with everything so far. */
    | { status: 'incomplete' }
    | { status: 'invalid' }
    /** `serverName` is lower case without a trailing dot, or null when none was sent. */
    | { status: 'ok'; serverName: string | null };

const INCOMPLETE: ClientHello = { status: 'incomplete' };
const INVALID: ClientHello = { status: 'invalid' };

/** `data` is everything received so far on the connection. */
export function readClientHello(data: Buffer): ClientHello {
    const message = handshakeMessage(data);
    if (message === 'invalid') return INVALID;
    // Whatever is still missing must fit within the limit.
    if (message === 'incomplete') return data.length >= MAX_HELLO_BYTES ? INVALID : INCOMPLETE;
    try {
        return { status: 'ok', serverName: serverName(message) };
    } catch {
        return INVALID;
    }
}

/** The ClientHello's body, joined from as many handshake records as it spans. */
function handshakeMessage(data: Buffer): Buffer | 'incomplete' | 'invalid' {
    const fragments: Buffer[] = [];
    let collected = 0;
    let needed = 4;
    let offset = 0;
    while (collected < needed) {
        if (fragments.length >= MAX_RECORDS) return 'invalid';
        // Check what has arrived of the record header, to refuse other protocols early.
        if (data.length > offset && data[offset] !== RECORD_HANDSHAKE) return 'invalid';
        if (data.length > offset + 1 && data[offset + 1] !== 3) return 'invalid';
        if (data.length < offset + 5) return 'incomplete';
        const length = data.readUInt16BE(offset + 3);
        if (length === 0 || length > MAX_RECORD_LENGTH) return 'invalid';
        const end = offset + 5 + length;
        if (end > MAX_HELLO_BYTES) return 'invalid';
        if (data.length < end) return 'incomplete';
        fragments.push(data.subarray(offset + 5, end));
        collected += length;
        offset = end;
        if (needed === 4 && collected >= 4) {
            const head = Buffer.concat(fragments);
            if (head[0] !== HANDSHAKE_CLIENT_HELLO) return 'invalid';
            needed = 4 + head.readUIntBE(1, 3);
            if (needed > MAX_HELLO_BYTES) return 'invalid';
        }
    }
    return Buffer.concat(fragments).subarray(4, needed);
}

/** A cursor over one length-delimited structure; reading past its end throws. */
class Reader {
    private offset = 0;

    constructor(private readonly data: Buffer) { }

    get left(): number {
        return this.data.length - this.offset;
    }

    bytes(length: number): Buffer {
        if (length > this.left) throw new RangeError('truncated');
        const out = this.data.subarray(this.offset, this.offset + length);
        this.offset += length;
        return out;
    }

    number(size: 1 | 2): number {
        return this.bytes(size).readUIntBE(0, size);
    }

    /** A field preceded by its length in `size` bytes. */
    vector(size: 1 | 2): Buffer {
        return this.bytes(this.number(size));
    }
}

/** Throws when the message is malformed. */
function serverName(body: Buffer): string | null {
    const hello = new Reader(body);
    hello.bytes(2 + 32); // version and random
    if (hello.vector(1).length > 32) throw new RangeError('session id');
    const suites = hello.vector(2);
    if (suites.length < 2 || suites.length % 2) throw new RangeError('cipher suites');
    if (hello.vector(1).length < 1) throw new RangeError('compression');
    if (!hello.left) return null;

    const extensions = new Reader(hello.vector(2));
    if (hello.left) throw new RangeError('trailing bytes');
    let name: string | null = null;
    let seen = false;
    while (extensions.left) {
        const type = extensions.number(2);
        const value = extensions.vector(2);
        if (type !== EXTENSION_SERVER_NAME) continue;
        // Two of them could make the relay and the server disagree on the name.
        if (seen) throw new RangeError('repeated server_name');
        seen = true;
        name = hostName(value);
    }
    return name;
}

function hostName(extension: Buffer): string {
    const outer = new Reader(extension);
    const list = new Reader(outer.vector(2));
    if (outer.left) throw new RangeError('trailing bytes');
    const type = list.number(1);
    const raw = list.vector(2);
    // RFC 6066 allows one name of each type, and only one type exists.
    if (type !== NAME_TYPE_HOST || list.left) throw new RangeError('server name list');
    const name = raw.toString('latin1').replace(/\.$/, '');
    if (name.length === 0 || name.length > 253 || !/^[A-Za-z0-9-]{1,63}(\.[A-Za-z0-9-]{1,63})*$/.test(name)) {
        throw new RangeError('server name');
    }
    return name.toLowerCase();
}
