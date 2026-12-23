import { CanDeactivateFn } from '@angular/router';

export const unsavedWorkGuard: CanDeactivateFn<{ confirmLeave(): Promise<boolean> }> = (screen) => screen.confirmLeave();
