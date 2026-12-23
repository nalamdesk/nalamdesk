/**
 * What an address is limited under: one IPv6 user usually holds a whole /64;
 * IPv4, also when written inside IPv6, counts by itself.
 */
export function addressKey(ip: string): string {
    const address = ip.toLowerCase().replace(/%.*$/, '');
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(address);
    if (mapped) return mapped[1]!;
    if (!address.includes(':')) return address;
    const [head = '', tail] = address.split('::');
    const groups = head ? head.split(':') : [];
    if (tail !== undefined) {
        const end = tail ? tail.split(':') : [];
        while (groups.length + end.length < 8) groups.push('0');
        groups.push(...end);
    }
    return `${groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

/** How many of something each key holds at once. */
export class Counter {
    private readonly counts = new Map<string, number>();

    /** Takes a place for `key` unless it already holds `limit`. */
    take(key: string, limit: number): boolean {
        const count = this.counts.get(key) ?? 0;
        if (count >= limit) return false;
        this.counts.set(key, count + 1);
        return true;
    }

    release(key: string): void {
        const count = this.counts.get(key) ?? 0;
        if (count <= 1) this.counts.delete(key);
        else this.counts.set(key, count - 1);
    }
}
