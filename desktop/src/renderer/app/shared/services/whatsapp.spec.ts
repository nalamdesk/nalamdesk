import { describe, expect, it, vi } from 'vitest';
import { appointmentMessage, whatsappLink, whatsappNumber } from './whatsapp';
import { openInBrowser } from './external-link';

describe('whatsappNumber', () => {
    it('reads Indian mobiles however they were typed', () => {
        for (const raw of ['9876543210', '98765 43210', '098765-43210', '919876543210', '+91 98765 43210']) {
            expect(whatsappNumber(raw), raw).toBe('919876543210');
        }
    });

    it('keeps another country code when it is written with a plus', () => {
        expect(whatsappNumber('+971 50 123 4567')).toBe('971501234567');
    });

    it('offers nothing for a number that cannot be trusted', () => {
        for (const raw of ['', null, undefined, '12345', '1234567890', '9876543210 / 9123456780', '9876543210, 9123456780', 'nil', '+12']) {
            expect(whatsappNumber(raw), String(raw)).toBeNull();
        }
    });
});

describe('appointment message', () => {
    it('carries only the clinic, date and time', () => {
        const text = appointmentMessage(null, { clinic: 'Asha Clinic', date: '2026-12-25', time: '14:30' });
        expect(text).toBe(`Hello, your appointment at Asha Clinic is on ${new Date(2026, 11, 25).toLocaleDateString('en-IN',
            { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })} at ${new Date(2000, 0, 1, 14, 30).toLocaleTimeString('en-IN',
            { hour: 'numeric', minute: '2-digit' })}.`);
    });

    it('reads well without a clinic name or a time', () => {
        const text = appointmentMessage(null, { date: '2026-12-25' });
        expect(text).toMatch(/^Hello, your appointment is on .*2026\.$/);
        expect(text).not.toContain('{');
    });

    it('builds a link that keeps every character of the message', () => {
        const url = new URL(whatsappLink('919876543210', 'At R&D #2, 5 pm?'));
        expect(url.origin + url.pathname).toBe('https://wa.me/919876543210');
        expect(url.searchParams.get('text')).toBe('At R&D #2, 5 pm?');
    });
});

describe('openInBrowser', () => {
    const run = (bridge: unknown) => {
        const event = { preventDefault: vi.fn() } as unknown as Event;
        (globalThis as any).electron = bridge;
        try {
            openInBrowser(event, 'https://wa.me/91');
        } finally {
            delete (globalThis as any).electron;
        }
        return event;
    };

    it('uses the single-PC and joined-computer bridges', () => {
        const single = vi.fn();
        const joined = vi.fn();
        expect(run({ utils: { openExternal: single } }).preventDefault).toHaveBeenCalled();
        expect(run({ openExternal: joined }).preventDefault).toHaveBeenCalled();
        expect(single).toHaveBeenCalledWith('https://wa.me/91');
        expect(joined).toHaveBeenCalledWith('https://wa.me/91');
    });

    it('leaves the link alone in a plain browser', () => {
        expect(run(undefined).preventDefault).not.toHaveBeenCalled();
    });
});
