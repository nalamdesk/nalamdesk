import { Component, OnInit, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { Router, RouterLink } from '@angular/router';

import { AuthService } from '../services/auth.service';
import { DataService } from '../services/api.service';
import { CloudOfferService } from '../services/cloud-offer.service';
import { ServerConnectionService } from '../services/server-connection.service';
import { InstallService } from '../shared/services/install.service';
import { TourService } from '../shared/services/tour.service';
import { UnsavedWorkService } from '../shared/services/unsaved-work.service';
import { BILLING_ROLES } from '../guards/billing.guard';
import { TranslatePipe } from '../i18n/t.pipe';
import { LanguagePickerComponent } from '../i18n/language-picker.component';
import { FacilitySwitcherComponent } from '../shared/components/facility-switcher/facility-switcher.component';
import { InstallHelpComponent } from '../shared/components/install-help/install-help.component';
import { SealedIdentityComponent } from '../shared/components/sealed-identity.component';
import { isSealedRecords } from '../services/sealed-mode';

interface MoreLink {
  path: string;
  label: string;
  /** 24px outline icon, as SVG path data. */
  icon: string;
}

/**
 * The phone's More page: everything that is not on the bottom bar, then the
 * signed-in person's own actions. Wider screens have the side menu.
 */
@Component({
  selector: 'app-more',
  standalone: true,
  imports: [CommonModule, RouterLink, TranslatePipe, LanguagePickerComponent, FacilitySwitcherComponent, InstallHelpComponent, SealedIdentityComponent],
  template: `
    <div class="h-full overflow-y-auto bg-gray-100 pb-6">
      <header class="bg-white px-4 py-3">
        <h1 class="font-display text-[28px] font-bold leading-9 tracking-tight text-gray-900">{{ 'More' | t }}</h1>
        <p *ngIf="clinicName" class="text-[15px] leading-5 text-gray-600">{{ clinicName }}</p>
        <app-facility-switcher></app-facility-switcher>
        @if (sealed) {
          <div class="mt-2">@defer { <app-sealed-identity></app-sealed-identity> }</div>
        }
      </header>

      <ul class="border-t border-gray-200 bg-white" data-testid="more-pages">
        <li *ngFor="let link of links; trackBy: trackPath">
          <a [routerLink]="link.path" class="flex min-h-[54px] items-center gap-3.5 border-b border-gray-200 px-4 text-base font-medium text-gray-900 active:bg-gray-100">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" class="flex-none text-gray-600"><path [attr.d]="link.icon"/></svg>
            <span class="flex-1">{{ link.label | t }}</span>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" class="flex-none text-gray-500"><path d="m9 5 7 7-7 7"/></svg>
          </a>
        </li>
      </ul>

      <h2 class="break-words px-4 pb-2 pt-5 font-display text-base font-bold text-gray-900">{{ userName }}</h2>
      <div class="border-t border-gray-200 bg-white">
        <div class="flex min-h-[54px] items-center border-b border-gray-200 px-4"><app-language-picker></app-language-picker></div>
        <a routerLink="/profile" class="flex min-h-[54px] items-center border-b border-gray-200 px-4 text-base font-medium text-gray-900">{{ 'Change password' | t }}</a>
        <a *ngIf="sealed && isAdmin" routerLink="/getting-started" class="flex min-h-[54px] items-center border-b border-gray-200 px-4 text-base font-medium text-gray-900">{{ 'Getting started' | t }}</a>
        <button type="button" (click)="tour()" class="flex !min-h-[54px] w-full items-center border-b border-gray-200 px-4 text-left text-base font-medium text-gray-900">{{ 'Take a product tour' | t }}</button>
        <button *ngIf="install?.offered()" type="button" (click)="showInstallHelp = true" data-testid="install-menu"
                class="flex min-h-[54px] w-full items-center border-b border-gray-200 px-4 text-left text-base font-medium text-gray-900">{{ 'Install on this phone' | t }}</button>
        <button type="button" (click)="logout()" data-testid="more-logout"
                class="flex min-h-[54px] w-full items-center border-b border-gray-200 px-4 text-left text-base font-medium text-red-700">{{ 'Logout' | t }}</button>
      </div>

      <app-install-help *ngIf="showInstallHelp" (closed)="showInstallHelp = false"></app-install-help>
    </div>
  `
})
export class MoreComponent implements OnInit {
  readonly sealed = isSealedRecords();
  private readonly auth = inject(AuthService);
  private readonly data = inject(DataService);
  private readonly tourService = inject(TourService);
  private readonly unsavedWork = inject(UnsavedWorkService);
  private readonly server = inject(ServerConnectionService, { optional: true });
  private readonly cloudOffer = inject(CloudOfferService, { optional: true });
  readonly install = inject(InstallService, { optional: true });
  readonly router = inject(Router);

  clinicName = '';
  showInstallHelp = false;

  get userName(): string {
    return this.auth.getUser()?.name || '';
  }

  get isAdmin(): boolean {
    return this.auth.getUser()?.role === 'admin';
  }

  /** The same pages, for the same roles, as the side menu. */
  get links(): MoreLink[] {
    const role = this.auth.getUser()?.role;
    const admin = role === 'admin';
    return [
      { path: '/visits', label: 'Visits', icon: 'M6 2.5h8l5 5V21a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V3.5a1 1 0 0 1 1-1zM14 2.5V8h5M9 13h6M9 17h6' },
      { path: '/queue-history', label: 'Queue History', icon: 'M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5M12 7.5V12l3 2' },
      ...(!this.server?.demo() && this.cloudOffer?.booking()
        ? [{ path: '/online-booking', label: 'Online Booking', icon: 'M2 12a10 10 0 1 0 20 0a10 10 0 1 0-20 0M2 12h20M12 2c5 5 5 15 0 20M12 2c-5 5-5 15 0 20' }] : []),
      { path: '/follow-ups', label: 'Follow-ups', icon: 'M5 4.5h14a2 2 0 0 1 2 2V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6.5a2 2 0 0 1 2-2zM3 10h18M9 15.5l2 2 4-4' },
      { path: '/pharmacy', label: 'Pharmacy', icon: 'm10.5 20.5 10-10a5 5 0 0 0-7-7l-10 10a5 5 0 0 0 7 7zM8.5 8.5l7 7' },
      ...(BILLING_ROLES.includes(role) ? [{ path: '/payments', label: 'Payments', icon: 'M7 4h11M7 9h11M7 4h3a5 5 0 0 1 0 10H7l8 7' }] : []),
      ...(admin ? [
        { path: '/reports', label: 'Reports', icon: 'M3 3v16a2 2 0 0 0 2 2h16M18 17V9M13 17V5M8 17v-3' },
        { path: '/settings', label: 'Settings', icon: 'M4 7h10M18 7h2M4 17h2M10 17h10M14 4.5v5M8 14.5v5' }
      ] : [])
    ];
  }

  /** The list is rebuilt on every pass: without this a tap could land on a link being replaced. */
  trackPath(_: number, link: MoreLink): string {
    return link.path;
  }

  ngOnInit(): void {
    void this.cloudOffer?.load();
    void this.data.invoke<any>('getPublicSettings')
      .then((settings) => { this.clinicName = settings?.clinic_name || ''; })
      .catch(() => undefined);
  }

  tour(): void {
    try { localStorage.removeItem('nd.tour.dismissed'); } catch { /* ignore */ }
    this.tourService.start(this.auth.getUser()?.role || '');
  }

  async logout(): Promise<void> {
    // Asked first: logging out ends the session a save would need.
    if (!(await this.unsavedWork.confirmLeave())) return;
    try {
      await this.auth.logout();
    } catch (e) {
      console.error(e);
    }
  }
}
