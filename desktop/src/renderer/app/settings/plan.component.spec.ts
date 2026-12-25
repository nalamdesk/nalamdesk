/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BillingView, PlanOffer } from '../../../shared/billing';
import { billingAvailable, PlanComponent } from './plan.component';

const quotas = { abdmCallsPerDay: 2000, backupStoredBytes: 10 * 1024 ** 3, backupUploadsPerDay: 2 };
const offer = (patch: Partial<PlanOffer> = {}): PlanOffer => ({ plan: 'starter', price: 299_900, quotas, kind: 'new', amount: 299_900, ...patch });
const view = (patch: object = {}): BillingView => ({
    available: true, linked: true, configured: true, testMode: true, enforced: false, plan: null, paidUntil: null, next: null,
    quotas, offers: [offer()], pending: null, payments: [], ...patch
});
const zone = { run: (work: () => unknown) => work() };

describe('PlanComponent', () => {
    afterEach(() => { delete (window as any).electron; });
    const create = (data: unknown) => new PlanComponent(data as never, zone as never);

    it('shows the plan and starts a payment through the server', async () => {
        const invoke = vi.fn(async (method: string) => method === 'billingCheckout'
            ? { url: 'https://rzp.io/i/x', amount: 299_900, testMode: true }
            : view({ pending: { url: 'https://rzp.io/i/x', plan: 'starter', amount: 299_900 } }));
        const component = create({ invoke });
        await component.ngOnInit();
        expect(component.current).toBe('No plan yet.');
        expect(component.action(offer())).toBe('Buy for ₹2,999');
        await component.buy('starter');
        expect(invoke).toHaveBeenCalledWith('billingCheckout', { plan: 'starter' });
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

    it('words each kind of purchase, and shows errors', async () => {
        const component = create({ invoke: vi.fn(async () => { throw new Error('Payments are not set up yet.'); }) });
        expect(component.action(offer({ kind: 'renewal' }))).toBe('Renew for ₹2,999');
        expect(component.action(offer({ plan: 'pro', kind: 'upgrade', amount: 649_950 }))).toBe('Upgrade for ₹6,499.5');
        expect(component.action(offer({ kind: 'downgrade' }))).toBe('Move to Starter next year for ₹2,999');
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
