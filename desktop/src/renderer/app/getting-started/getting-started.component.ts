import { Component, OnInit, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { CloudLinkComponent } from '../settings/cloud-link.component';
import { signedInFacility, type AdminFacility, type FacilityAdminData } from '../settings/facilities-admin.component';
import { HFR_ID } from '../../../shared/hfr-id';
import { CloudOfferService } from '../services/cloud-offer.service';
import { DataService } from '../services/api.service';
import { AuthService } from '../services/auth.service';
import { changeDemoData, confirmDemoChange, type DemoChange } from '../shared/demo-data';
import { DialogService } from '../shared/services/dialog.service';
import { ToastService } from '../shared/services/toast.service';
import { TourService } from '../shared/services/tour.service';

/**
 * What an administrator of an organisation we host may want to do first. It
 * opens after setup and stays in the menu, so nothing on it is a one-time offer.
 * Not OnPush: the pairing card inside it is not either, and would not redraw.
 */
@Component({
  selector: 'app-getting-started',
  standalone: true,
  imports: [CloudLinkComponent, FormsModule, RouterLink],
  template: `
    <div class="h-full w-full overflow-y-auto p-4 md:p-8">
      <div class="mx-auto max-w-3xl space-y-4">
        <header>
          <h1 class="text-2xl font-bold text-gray-800">Getting started</h1>
          <p class="mt-1 text-sm text-gray-600">Do these in any order, or skip them. This page stays in your menu.</p>
        </header>

        <section class="rounded-lg border border-gray-200 bg-white p-4 md:p-6" data-testid="start-hfr">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <h2 class="text-lg font-medium text-gray-800">Add your HFR ID</h2>
            @if (facility()?.abdm_hfr_id; as id) {
              <span class="rounded-full bg-green-50 px-3 py-1 font-mono text-xs font-bold text-green-800" data-testid="hfr-saved">{{ id }}</span>
            } @else if (skipped()) {
              <span class="rounded-full bg-gray-100 px-3 py-1 text-xs font-bold text-gray-600">Skipped for now</span>
            }
          </div>
          @if (editing()) {
            <p class="mt-1 text-sm text-gray-600">Your facility's number in the government's Health Facility Registry. ABDM needs it.</p>
            <form class="mt-4" (ngSubmit)="saveHfr()" novalidate>
              <label class="mb-1 block text-sm font-medium text-gray-700" for="hfr-id">HFR ID</label>
              <input id="hfr-id" name="hfr" class="input input-bordered w-full max-w-xs font-mono" [(ngModel)]="hfr" placeholder="IN2710000123"
                     maxlength="12" autocomplete="off" autocapitalize="characters" spellcheck="false"
                     [attr.aria-invalid]="!!hfrError()" aria-describedby="hfr-help" />
              <p id="hfr-help" class="mt-1 text-xs" [class]="hfrError() ? 'text-red-600' : 'text-gray-500'" [attr.role]="hfrError() ? 'alert' : null">
                {{ hfrError() || 'IN followed by 10 digits.' }}
              </p>
              <div class="mt-4 flex flex-wrap gap-2">
                <button type="submit" class="btn btn-primary btn-sm" [disabled]="busy() || !facility()">Save</button>
                @if (facility()?.abdm_hfr_id) {
                  <button type="button" class="btn btn-ghost btn-sm" (click)="editing.set(false)">Cancel</button>
                } @else {
                  <button type="button" class="btn btn-ghost btn-sm" (click)="skip()">Skip for now</button>
                }
              </div>
            </form>
          } @else {
            @if (facility()?.abdm_hfr_id && offer.pairing()) {
              <p class="mt-1 text-sm text-gray-600">Saved. Next, connect it to ABDM below.</p>
            }
            <button type="button" class="btn btn-outline btn-sm mt-3" (click)="edit()">{{ facility()?.abdm_hfr_id ? 'Change' : 'Add HFR ID' }}</button>
          }
        </section>

        @if (facility()?.abdm_hfr_id; as id) {
          @if (!editing() && offer.pairing()) {
            <app-cloud-link class="block [&>div]:!mt-0" [isAdmin]="true"></app-cloud-link>
          }
        }

        <section class="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-gray-200 bg-white p-4 md:p-6">
          <div class="min-w-0 flex-1 basis-64">
            <h2 class="text-lg font-medium text-gray-800">Add your staff</h2>
            <p class="mt-1 text-sm text-gray-600">Give each person their own account, and one for your own daily work.</p>
          </div>
          <a class="btn btn-outline btn-sm" routerLink="/settings" [queryParams]="{ tab: 'users' }">Open Users</a>
        </section>

        <section class="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-gray-200 bg-white p-4 md:p-6">
          <div class="min-w-0 flex-1 basis-64">
            <h2 class="text-lg font-medium text-gray-800">Add your other devices</h2>
            <p class="mt-1 text-sm text-gray-600">Sign in on the new device, then allow it from here.</p>
          </div>
          <a class="btn btn-outline btn-sm" routerLink="/settings" [queryParams]="{ tab: 'computers' }">Open Devices</a>
        </section>

        <section class="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-gray-200 bg-white p-4 md:p-6">
          <div class="min-w-0 flex-1 basis-64">
            <h2 class="text-lg font-medium text-gray-800">Take the guided tour</h2>
            <p class="mt-1 text-sm text-gray-600">Two minutes through the queue, patients, visits and settings.</p>
          </div>
          <button type="button" class="btn btn-outline btn-sm" (click)="tour()">Start the tour</button>
        </section>

        <section class="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-gray-200 bg-white p-4 md:p-6" data-testid="start-demo">
          <div class="min-w-0 flex-1 basis-64">
            <h2 class="text-lg font-medium text-gray-800">Try it with demo data</h2>
            @switch (demo()) {
              @case ('loaded') {
                <p class="mt-1 text-sm text-gray-600">160 made-up patients are loaded. Removing them deletes everything recorded for them, including your changes, on every device. Patients you added yourself stay. To start afresh, remove the demo data and load it again.</p>
              }
              @case ('own-patients') {
                <p class="mt-1 text-sm text-gray-600">Demo data loads only while you have no patients of your own, so the two never mix.</p>
              }
              @default {
                <p class="mt-1 text-sm text-gray-600">Loads 160 made-up patients with visits, bills and stock. You can remove them at any time.</p>
              }
            }
          </div>
          @if (demo() === 'loaded') {
            <button type="button" class="btn btn-outline btn-error btn-sm" [disabled]="busy()" (click)="changeDemo('remove')">Remove demo data</button>
          } @else if (demo() === 'empty') {
            <button type="button" class="btn btn-outline btn-sm" [disabled]="busy()" (click)="changeDemo('load')">Load demo data</button>
          }
        </section>
      </div>
    </div>
  `
})
export class GettingStartedComponent implements OnInit {
  private readonly data = inject(DataService);
  private readonly auth = inject(AuthService);
  private readonly dialog = inject(DialogService);
  private readonly toast = inject(ToastService);
  private readonly tours = inject(TourService);
  readonly offer = inject(CloudOfferService);

  readonly facility = signal<AdminFacility | null>(null);
  readonly editing = signal(false);
  readonly skipped = signal(false);
  readonly hfrError = signal('');
  readonly demo = signal<'unknown' | 'empty' | 'loaded' | 'own-patients'>('unknown');
  readonly busy = signal(false);
  hfr = '';

  async ngOnInit(): Promise<void> {
    await Promise.all([this.loadFacility(), this.loadDemo(), this.offer.load()]);
  }

  private async loadFacility(): Promise<void> {
    try {
      const { facilities } = await this.data.invoke<FacilityAdminData>('getFacilityAdmin');
      this.facility.set(signedInFacility(facilities, this.auth.getUser()?.facilityId) ?? null);
      this.editing.set(!this.facility()?.abdm_hfr_id);
    } catch (e) {
      this.failed(e);
    }
  }

  private async loadDemo(): Promise<void> {
    try {
      const { seeded } = await this.data.invoke<{ seeded: boolean }>('getDemoSeedState');
      const stats = seeded ? null : await this.data.invoke<{ totalPatients: number }>('getDashboardStats');
      this.demo.set(seeded ? 'loaded' : stats!.totalPatients ? 'own-patients' : 'empty');
    } catch (e) {
      this.failed(e);
    }
  }

  private failed(e: unknown): void {
    this.toast.error(e instanceof Error ? e.message : 'Something went wrong. Try again.');
  }

  edit(): void {
    this.hfr = this.facility()?.abdm_hfr_id ?? '';
    this.hfrError.set('');
    this.editing.set(true);
  }

  skip(): void {
    this.skipped.set(true);
    this.editing.set(false);
  }

  async saveHfr(): Promise<void> {
    const id = this.hfr.trim().toUpperCase();
    if (!HFR_ID.test(id)) {
      this.hfrError.set('Enter IN followed by 10 digits.');
      return;
    }
    this.hfrError.set('');
    this.busy.set(true);
    try {
      await this.data.invoke('saveFacility', { ...this.facility()!, abdm_hfr_id: id });
      await this.loadFacility();
    } catch (e) {
      this.hfrError.set(e instanceof Error ? e.message : 'Could not save it. Try again.');
    } finally {
      this.busy.set(false);
    }
  }

  tour(): void {
    this.tours.start(this.auth.getUser()?.role ?? '');
  }

  async changeDemo(change: DemoChange): Promise<void> {
    if (!await confirmDemoChange(change, this.dialog)) return;
    this.busy.set(true);
    try {
      await changeDemoData(change, () => this.loadDemo(), { data: this.data, dialog: this.dialog, toast: this.toast });
    } finally {
      this.busy.set(false);
    }
  }
}
