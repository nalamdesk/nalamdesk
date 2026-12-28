import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';
import { isSealedRecords } from '../services/sealed-mode';

/** Pages that only an organisation we host has. */
export const hostedGuard: CanActivateFn = () => isSealedRecords() || inject(Router).createUrlTree(['/dashboard']);
