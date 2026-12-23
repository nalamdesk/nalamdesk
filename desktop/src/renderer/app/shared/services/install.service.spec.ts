import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InstallService, InstallPromptEvent } from './install.service';

const zone = { run: (fn: () => unknown) => fn() } as any;

function screen({ phone = true, standalone = false } = {}) {
    window.matchMedia = vi.fn((query: string) => ({
        matches: query.includes('max-width') ? phone : standalone,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn()
    })) as any;
}

function chromeOffers() {
    const event = new Event('beforeinstallprompt', { cancelable: true }) as InstallPromptEvent;
    (event as any).prompt = vi.fn(async () => undefined);
    (event as any).userChoice = Promise.resolve({ outcome: 'accepted' });
    window.dispatchEvent(event);
    return event;
}

describe('InstallService', () => {
    const made: InstallService[] = [];
    const create = () => {
        const service = new InstallService(zone);
        made.push(service);
        return service;
    };

    // A phone browser: no desktop app around the page.
    beforeEach(() => {
        delete (window as any).electron;
        delete (window as any).nalamdeskClient;
    });

    afterEach(() => {
        made.splice(0).forEach((s) => s.ngOnDestroy());
        delete (window as any).electron;
        delete (window as any).nalamdeskClient;
        delete (navigator as any).standalone;
        delete (window as any).matchMedia;
    });

    it('is offered in a phone browser', () => {
        screen();
        expect(create().offered()).toBe(true);
    });

    it('is not offered at desktop widths', () => {
        screen({ phone: false });
        expect(create().offered()).toBe(false);
    });

    it('is not offered in the desktop app, joined or not', () => {
        screen();
        (window as any).electron = {};
        expect(create().offered()).toBe(false);
        delete (window as any).electron;
        (window as any).nalamdeskClient = {};
        expect(create().offered()).toBe(false);
    });

    it('is not offered once installed', () => {
        screen({ standalone: true });
        expect(create().offered()).toBe(false);
        screen();
        (navigator as any).standalone = true;
        expect(create().offered()).toBe(false);
    });

    it('goes away when the browser reports the install', () => {
        screen();
        const service = create();
        window.dispatchEvent(new Event('appinstalled'));
        expect(service.offered()).toBe(false);
    });

    it("keeps Chrome's prompt until the person taps, and uses it once", async () => {
        screen();
        const service = create();
        const event = chromeOffers();
        expect(event.defaultPrevented).toBe(true);
        expect(event.prompt).not.toHaveBeenCalled();
        await service.install();
        await service.install();
        expect(event.prompt).toHaveBeenCalledTimes(1);
        expect(service.prompt()).toBeNull();
    });

    it('leaves the prompt to the browser on a desktop', () => {
        screen({ phone: false });
        const service = create();
        expect(chromeOffers().defaultPrevented).toBe(false);
        expect(service.prompt()).toBeNull();
    });
});
