import { CommonModule } from '@angular/common';
import { Component, OnDestroy, OnInit, inject } from '@angular/core';
import { TranslatePipe } from '../i18n/t.pipe';
import { AuthService } from '../services/auth.service';
import { CloudService } from '../services/cloud.service';
import { isSealedRecords } from '../services/sealed-mode';
import { DialogService } from '../shared/services/dialog.service';
import { BookingHoursComponent } from './booking-hours.component';
import { BookingPageComponent } from './booking-page.component';
import { BookingRequestsComponent } from './booking-requests.component';
import { bookingErrorText } from './booking-errors';

type Tab = 'requests' | 'hours' | 'page';

@Component({
  selector: 'app-online-booking',
  standalone: true,
  imports: [CommonModule, TranslatePipe, BookingRequestsComponent, BookingHoursComponent, BookingPageComponent],
  template: `
    <div class="h-full w-full overflow-y-auto p-4 md:p-6">
      <div class="mx-auto flex max-w-6xl flex-col gap-4">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <h1 class="text-2xl font-bold text-gray-900">{{ 'Online Booking' | t }}</h1>
          <label *ngIf="isAdmin && cloudPaired" class="flex min-h-[44px] cursor-pointer items-center gap-3 font-semibold text-gray-900">
            <input type="checkbox" role="switch" class="toggle toggle-primary" [checked]="listed" [disabled]="switching" (click)="toggleListing($event)" />
            {{ 'Taking requests' | t }}
          </label>
        </div>

        <div *ngIf="cloudPaired === false" role="status" data-testid="booking-setup-banner"
             class="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
          <p class="font-semibold">{{ setupProblem || (sealed ? "Online booking isn't set up for this clinic" : "Online booking isn't set up on this computer") }}</p>
          <p class="mt-1">Patients see your hours and page only after an admin pairs this clinic with NalamDesk Cloud in Settings → General and turns on online booking.</p>
        </div>

        <div *ngIf="isAdmin" role="tablist" class="flex gap-6 border-b border-gray-200">
          <button *ngFor="let t of tabs" type="button" role="tab" [id]="'booking-tab-' + t.id" [attr.aria-selected]="tab === t.id" [attr.aria-controls]="'booking-panel-' + t.id"
                  class="-mb-px min-h-[46px] border-b-[3px] px-0.5 text-base font-semibold"
                  [ngClass]="tab === t.id ? 'border-gray-900 text-gray-900' : 'border-transparent text-gray-600'"
                  (click)="tab = t.id">
            {{ t.label | t }}<span *ngIf="t.id === 'requests' && waiting" class="ml-1.5">{{ waiting }}</span>
          </button>
        </div>

        <div role="tabpanel" id="booking-panel-requests" [hidden]="tab !== 'requests'">
          <app-booking-requests (waiting)="waiting = $event"></app-booking-requests>
        </div>
        <div role="tabpanel" id="booking-panel-hours" *ngIf="tab === 'hours'">
          <app-booking-hours></app-booking-hours>
        </div>
        <div role="tabpanel" id="booking-panel-page" *ngIf="tab === 'page'">
          <app-booking-page [listed]="listed"></app-booking-page>
        </div>
      </div>
    </div>
  `
})
export class OnlineBookingComponent implements OnInit, OnDestroy {
  readonly sealed = isSealedRecords();
  readonly tabs: { id: Tab; label: string }[] = [
    { id: 'requests', label: 'Requests' },
    { id: 'hours', label: 'Hours' },
    { id: 'page', label: 'Booking page' }
  ];
  tab: Tab = 'requests';
  waiting = 0;
  listed = false;
  switching = false;
  /** False when this computer is not paired with NalamDesk Cloud; null while unknown. */
  cloudPaired: boolean | null = null;
  /** Why the clinic computer could not say, with sealed records. */
  setupProblem = '';
  private stopPairingListener: () => void = () => undefined;

  private readonly cloud = inject(CloudService);
  private readonly auth = inject(AuthService);
  private readonly dialog = inject(DialogService);

  /** Only an admin changes what patients see. */
  get isAdmin(): boolean {
    return this.auth.getUser()?.role === 'admin';
  }

  ngOnInit() {
    this.stopPairingListener = this.cloud.onPairingChanged(() => void this.loadStatus());
    void this.loadStatus();
  }

  ngOnDestroy() {
    this.stopPairingListener();
  }

  async loadStatus(): Promise<void> {
    try {
      this.apply(await this.cloud.getStatus());
      this.setupProblem = '';
    } catch (e: any) {
      this.cloudPaired = this.sealed ? false : null;
      this.setupProblem = this.sealed ? String(e?.message || '') : '';
    }
  }

  private apply(status: CloudStatus | null): void {
    this.cloudPaired = status ? status.state === 'paired' : null;
    this.listed = !!status?.listingEnabled;
  }

  async toggleListing(event: Event): Promise<void> {
    // The box moves only once the cloud has agreed.
    event.preventDefault();
    if (this.switching) return;
    this.switching = true;
    try {
      if (this.listed) {
        const confirmed = await this.dialog.open({
          title: 'Stop taking requests?',
          message: 'The clinic leaves NalamBook until you turn this on again.',
          type: 'confirm',
          confirmText: 'Stop',
          cancelText: 'Keep'
        });
        if (confirmed) this.apply(await this.cloud.disableListing());
        return;
      }
      const { profile } = await this.cloud.getBookingProfile();
      if (!profile.name || !profile.city) {
        this.tab = 'page';
        await this.dialog.open({ title: 'Name and city needed', message: 'Add them under Booking page, save, then turn this on.', type: 'error' });
        return;
      }
      this.apply(await this.cloud.enableListing({ name: profile.name, city: profile.city, specialty: profile.specialty }));
    } catch (e) {
      await this.dialog.open({ title: 'Not changed', message: bookingErrorText(e), type: 'error' });
    } finally {
      this.switching = false;
    }
  }
}
