/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BillingView, PlanOffer } from '../../../shared/billing';
import { billingAvailable, PlanComponent } from './plan.component';

const quotas = { abdmCallsPerDay: 2000, backupStoredBytes: 10 * 1024 ** 3, backupUploadsPerDay: 2 };
const offer = (patch: Partial<PlanOffer> = {}): PlanOffer => ({ plan: 'starter', period: 'year', price: 299_900, quotas, kind: 'new', amount: 299_900, ...patch });
const view = (patch: object = {}): BillingView => ({
    available: true, linked: true, configured: true, testMode: true, enforced: false, plan: null, paidUntil: null, period: null, next: null,
    quotas, offers: [offer()], pending: null, payments: [], ...patch
});
const zone = { run: (work: () => unknown) => work() };

describe('PlanComponent', () => {
    afterEach(() => { delete (window as any).electron; });
    const create = (data: unknown) => new PlanComponent(data as never, zone as never);

    it('shows the plan and starts a payment through the server', async () => {
        const invoke = vi.fn(async (method: string) => method === 'billingCheckout'
            ? { url: 'https://rzp.io/i/x', amount: 299_900, testMode: true }
            : view({ pending: { url: 'https://rzp.io/i/x', plan: 'starter', period: 'year', amount: 299_900 } }));
        const component = create({ invoke });
        await component.ngOnInit();
        expect(component.current).toBe('No plan yet.');
        expect(component.action(offer())).toBe('Buy for ₹2,999');
        await component.buy('starter');
        expect(invoke).toHaveBeenCalledWith('billingCheckout', { plan: 'starter', period: 'year' });
        expect(component.payUrl).toBe('https://rzp.io/i/x');
    });

    it('opens the payment page in the browser from the desktop app, and forgets it once paid', async () => {
        const openExternal = vi.fn(async () => undefined);
        const status = vi.fn(async () => ({ ok: true, value: view({ plan: 'starter', paidUntil: 1 }) }));
        const checkout = vi.fn(async () => ({ ok: true, value: { url: 'https://rzp.io/i/x' } }));
        (window as any).electron = { billing: { status, checkout }, utils: { openExternal } };
        const component = create({ invoke: vi.fn() });
        await component.ngOnInit();
        await component.buy('starter');
        expect(openExternal).toHaveBeenCalledWith('https://rzp.io/i/x');
        await component.refresh();
        expect(component.payUrl).toBe('');
        expect(component.current).toBe('You are on the Starter plan.');
    });

    it('says when the last try to pay failed, for the link on screen', async () => {
        const failed = { at: 1, reason: 'Declined by the bank.' };
        const pending = { url: 'https://rzp.io/i/x', plan: 'starter', period: 'year', amount: 299_900, failed };
        const component = create({ invoke: vi.fn(async () => view({ pending })) });
        await component.ngOnInit();
        expect(component.failed).toEqual(failed);
        component.payUrl = 'https://rzp.io/i/another';
        expect(component.failed).toBeNull();
    });

    it('shows monthly or yearly prices, and buys the one shown', async () => {
        const offers = [offer({ period: 'month', price: 29_900, amount: 29_900 }), offer()];
        const invoke = vi.fn(async (method: string) => method === 'billingCheckout' ? { url: 'https://rzp.io/i/m' } : view({ offers }));
        const component = create({ invoke });
        await component.ngOnInit();
        expect(component.offers.map((o) => o.price)).toEqual([299_900]);
        component.period = 'month';
        expect(component.offers.map((o) => o.price)).toEqual([29_900]);
        await component.buy('starter');
        expect(invoke).toHaveBeenCalledWith('billingCheckout', { plan: 'starter', period: 'month' });
    });

    it('words each kind of purchase, and shows errors', async () => {
        const component = create({ invoke: vi.fn(async () => { throw new Error('Payments are not set up yet.'); }) });
        expect(component.action(offer({ kind: 'renewal' }))).toBe('Renew for ₹2,999');
        expect(component.action(offer({ plan: 'pro', kind: 'upgrade', amount: 649_950 }))).toBe('Upgrade for ₹6,499.5');
        expect(component.action(offer({ kind: 'downgrade' }))).toBe('Move to Starter when your plan ends, for ₹2,999');
        expect(component.reason(offer({ unavailable: 'too_early' }))).toContain('60 days');
        await component.ngOnInit();
        expect(component.error).toBe('Payments are not set up yet.');
        expect(component.details).toBeNull();
        expect(component.busy).toBe(false);
    });

    it('is offered only where billing exists', async () => {
        expect(await billingAvailable({ invoke: vi.fn(async () => true) } as never)).toBe(true);
        expect(await billingAvailable({ invoke: vi.fn(async () => { throw new Error('Forbidden'); }) } as never)).toBe(false);
        (window as any).electron = { billing: { available: async () => ({ ok: true, value: false }) } };
        expect(await billingAvailable({ invoke: vi.fn() } as never)).toBe(false);
    });
});
