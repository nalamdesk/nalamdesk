import { isIPv4, isIPv6 } from 'node:net';

/**
 * What sign-up limits count as one sender. An IPv6 subscriber holds a whole /64
 * and can use a new address for every request, so the /64 is what counts.
 */
export function addressKey(address: string | undefined): string {
    const ip = (address ?? '').trim().toLowerCase();
    if (isIPv4(ip)) return ip;
    if (!isIPv6(ip)) return 'unknown';
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
    if (mapped) return mapped[1]!;
    const [head = '', tail] = ip.split('%')[0]!.split('::');
    const left = head ? head.split(':') : [];
    const right = tail ? tail.split(':') : [];
    // A dotted ending stands for two groups.
    const width = (groups: string[]) => groups.reduce((n, group) => n + (group.includes('.') ? 2 : 1), 0);
    const zeros = tail === undefined ? 0 : Math.max(0, 8 - width(left) - width(right));
    const groups = [...left, ...Array<string>(zeros).fill('0'), ...right];
    return `${groups.slice(0, 4).map((group) => parseInt(group, 16).toString(16)).join(':')}::/64`;
}
