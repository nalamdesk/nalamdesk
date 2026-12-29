import { Component, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NavigationCancel, NavigationCancellationCode, NavigationEnd, NavigationError, Router } from '@angular/router';

/**
 * Covers the window until the first screen is there. Finding out who is signed
 * in can take seconds, while the records open or the server answers, and the
 * page would be blank for as long. `index.html` shows the same before Angular starts.
 */
@Component({
  selector: 'app-opening-screen',
  standalone: true,
  template: `
    @if (!arrived()) {
      <div class="fixed inset-0 z-40 flex flex-col items-center justify-center gap-4 bg-base-200" role="status" data-testid="opening-screen">
        <img src="assets/logo.png" alt="" class="h-16 w-16">
        <span class="loading loading-spinner loading-md text-primary" aria-hidden="true"></span>
        <p class="text-base text-gray-600">Opening NalamDesk…</p>
      </div>
    }
  `
})
export class OpeningScreenComponent {
  readonly arrived = signal(false);

  constructor() {
    inject(Router).events.pipe(takeUntilDestroyed()).subscribe((event) => {
      // A guard that sends on to another page has not arrived yet.
      const sentOn = event instanceof NavigationCancel
        && (event.code === NavigationCancellationCode.Redirect || event.code === NavigationCancellationCode.SupersededByNewNavigation);
      if (event instanceof NavigationEnd || event instanceof NavigationError || (event instanceof NavigationCancel && !sentOn)) this.arrived.set(true);
    });
  }
}
