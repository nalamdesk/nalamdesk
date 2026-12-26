import { describe, expect, it, vi } from 'vitest';
import { CloudOfferService } from './cloud-offer.service';
import { TourService } from '../shared/services/tour.service';

const service = (getStatus: () => Promise<unknown>) => new CloudOfferService({ getStatus } as any);

describe('CloudOfferService', () => {
    it('shows neither until asked, then what the build offers', async () => {
        const offer = service(async () => ({ offered: { pairing: true, booking: false } }));
        expect([offer.pairing(), offer.booking()]).toEqual([false, false]);
        await offer.load();
        expect([offer.pairing(), offer.booking()]).toEqual([true, false]);
    });

    it('asks once, and takes a server that does not say as offering both', async () => {
        const getStatus = vi.fn(async () => ({ state: 'unpaired' }));
        const offer = service(getStatus);
        await offer.load();
        await offer.load();
        expect([offer.pairing(), offer.booking()]).toEqual([true, true]);
        expect(getStatus).toHaveBeenCalledTimes(1);
    });

    it('asks again after no answer', async () => {
        const getStatus = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ offered: { pairing: false, booking: false } });
        const offer = service(getStatus);
        await offer.load();
        expect(offer.booking()).toBe(true);
        await offer.load();
        expect(offer.booking()).toBe(false);
    });

    it('leaves online booking out of the tour of a build without it', async () => {
        const offer = service(async () => ({ offered: { pairing: false, booking: false } }));
        await offer.load();
        const steps = new TourService({} as any, offer).stepsFor('admin');
        expect(steps.map((step) => step.route)).not.toContain('/online-booking');
        expect(steps[0]!.body).toBe('Patient totals and today\u2019s visits land here first. This is your morning starting point.');
    });
});
