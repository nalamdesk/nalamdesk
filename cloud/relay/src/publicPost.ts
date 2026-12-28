import * as dns from 'node:dns';
import * as https from 'node:https';
import * as net from 'node:net';

// Sending to an address a requester named. The same rules as the desktop's
// own pushes (HipService): HTTPS, a public host name, and a connection only
// to public addresses, so the relay cannot be pointed at anything internal.

const NOT_PUBLIC = (() => {
    const list = new net.BlockList();
    for (const [prefix, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
        ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]] as const) {
        list.addSubnet(prefix, bits, 'ipv4');
    }
    // Special-use blocks, Teredo among them, documentation, and 6to4.
    for (const [prefix, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
        list.addSubnet(prefix, bits, 'ipv6');
    }
    return list;
})();
/** Every other IPv6 block is private, or like NAT64 can carry an IPv4 address of any kind. */
const GLOBAL_IPV6 = new net.BlockList();
GLOBAL_IPV6.addSubnet('2000::', 3, 'ipv6');

export function isPublicAddress(address: string): boolean {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    const ip = mapped ? mapped[1]! : address;
    if (net.isIPv4(ip)) return !NOT_PUBLIC.check(ip, 'ipv4');
    return net.isIPv6(ip) && GLOBAL_IPV6.check(ip, 'ipv6') && !NOT_PUBLIC.check(ip, 'ipv6');
}

/** The address as sent to, or null when records may not go there. */
export function publicHttpsUrl(value: unknown): string | null {
    if (typeof value !== 'string' || value.length > 2048 || !URL.canParse(value)) return null;
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    const literal = /^[\d.]+$/.test(host) || host.startsWith('[');
    if (url.protocol !== 'https:' || literal || !host.includes('.') || url.username || url.password) return null;
    return url.toString();
}

type Resolver = (host: string, callback: (error: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void) => void;

/** The check and the connection use one answer, so a host cannot pass the check and then point elsewhere. */
export function publicLookup(resolve: Resolver = (host, callback) => dns.lookup(host, { all: true }, callback)) {
    return ((host, options, callback) => {
        resolve(host, (error, addresses) => {
            const refused = error ?? (addresses.length && addresses.every((entry) => isPublicAddress(entry.address))
                ? null : Object.assign(new Error('not a public address'), { code: 'ENOTPUBLIC' }));
            if (refused) return callback(refused, '', 0);
            return options.all ? callback(null, addresses) : callback(null, addresses[0]!.address, addresses[0]!.family);
        });
    }) as net.LookupFunction;
}

/** POSTs JSON and never follows a redirect. True on a 2xx. */
export function publicPost(url: string, body: string, timeoutMs: number, lookup = publicLookup()): Promise<boolean> {
    return new Promise((resolve) => {
        const request = https.request(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
            lookup,
            // Covers the whole call, not only silence on the socket.
            signal: AbortSignal.timeout(timeoutMs)
        }, (response) => {
            response.resume();
            const status = response.statusCode ?? 0;
            resolve(status >= 200 && status < 300);
        });
        request.on('error', () => resolve(false));
        request.end(body);
    });
}
