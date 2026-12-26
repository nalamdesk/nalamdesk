import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';
import { CloudOfferService } from './cloud-offer.service';

/** A build without online booking has no page for it either. */
export const onlineBookingGuard: CanActivateFn = async () => {
    const offer = inject(CloudOfferService);
    const router = inject(Router);
    await offer.load();
    return offer.booking() || router.parseUrl('/dashboard');
};
