import { describe, expect, it } from 'vitest';
import { addressKey } from '../src/address.js';

describe('what counts as one sender', () => {
    it('is the IPv4 address, or the IPv6 /64 however it is written', () => {
        expect(addressKey('203.0.113.7')).toBe('203.0.113.7');
        expect(addressKey('::ffff:203.0.113.7')).toBe('203.0.113.7');
        expect(addressKey('2001:db8::1')).toBe('2001:db8:0:0::/64');
        expect(addressKey('2001:0DB8:0000:0000:1:2:3:4')).toBe('2001:db8:0:0::/64');
        expect(addressKey('2001:db8:a:b::')).toBe('2001:db8:a:b::/64');
        expect(addressKey('::1')).toBe('0:0:0:0::/64');
        expect(addressKey('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
        expect(addressKey('64:ff9b::192.0.2.1')).toBe('64:ff9b:0:0::/64');
    });

    it('puts everything unreadable in one group', () => {
        for (const bad of [undefined, '', 'nonsense', '1.2.3', '2001:db8::zz']) expect(addressKey(bad)).toBe('unknown');
    });
});
