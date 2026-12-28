import { ApplicationConfig } from '@angular/core';
import { provideRouter, withHashLocation, withNavigationErrorHandler, withRouterConfig } from '@angular/router';
import { provideAnimations } from '@angular/platform-browser/animations';

import { routes } from './app.routes';
import { reloadForUpdate } from './shared/reload-for-update';

export const appConfig: ApplicationConfig = {
  providers: [
    // 'computed' puts the address bar back when a screen refuses a Back press.
    provideRouter(routes, withHashLocation(), withRouterConfig({ canceledNavigationResolution: 'computed' }),
      withNavigationErrorHandler((event) => { void reloadForUpdate(event); })),
    provideAnimations()
  ]
};
