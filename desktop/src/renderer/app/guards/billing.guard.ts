import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';
import { AuthService } from '../services/auth.service';

/** Roles that may take money. Main and the server enforce the same list on every call. */
export const BILLING_ROLES = ['admin', 'doctor', 'receptionist'];

export const billingGuard: CanActivateFn = () => {
    const authService = inject(AuthService);
    const router = inject(Router);

    if (authService.isLoggedIn() && BILLING_ROLES.includes(authService.getUser()?.role)) {
        return true;
    }

    return router.createUrlTree(['/dashboard']);
};
