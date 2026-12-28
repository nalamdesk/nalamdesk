import { Component, Input, NgZone, OnDestroy, OnInit, Optional } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { DataService } from '../services/api.service';
import { AuthService } from '../services/auth.service';
import { CloudService } from '../services/cloud.service';
import { LegalLinksComponent } from '../shared/components/legal-links.component';
import { isSealedRecords } from '../services/sealed-mode';
import { signedInFacility, type FacilityAdminData } from './facilities-admin.component';

/**
 * Pairing the current facility with NalamDesk Cloud (#154, #215), then
 * listing it for online booking. Three steps for the admin: send a request
 * with the facility's HFR ID, wait for NalamDesk to call the HFR-registered
 * contact with a code, type the code here. Each facility pairs on its own
 * HFR ID; with more than one, the admin sees every facility's state.
 */
@Component({
    selector: 'app-cloud-link',
    standalone: true,
    imports: [CommonModule, FormsModule, LegalLinksComponent],
    template: `
    <div *ngIf="shown" class="bg-white p-4 md:p-6 rounded-lg shadow-sm border border-gray-200 mt-6" data-testid="cloud-link">
      <h3 class="text-lg font-medium text-gray-800">{{ sealed ? 'Connect to ABDM' : 'NalamDesk Cloud' }}</h3>
      <p class="text-sm text-gray-500 mb-4">Pairs this facility with its HFR ID, for ABDM{{ offersBooking ? ' and online booking' : '' }}. Each facility pairs on its own HFR ID; switch facility to pair another.</p>

      <!-- With sealed records: a clinic computer is chosen, and off. -->
      <p *ngIf="loadError" class="text-sm text-gray-600 mb-3" data-testid="cloud-link-unavailable">{{ loadError }}</p>
      <p *ngIf="error" class="text-sm text-red-600 mb-3" role="alert">{{ error }}</p>

      <ng-container *ngIf="status as s">
        <p *ngIf="!s.configured" class="text-sm text-gray-600">Cloud pairing is not available in this build.</p>

        <ng-container *ngIf="s.configured">
          <!-- Not paired -->
          <div *ngIf="s.state === 'unpaired'">
            <ng-container *ngIf="isAdmin; else adminOnly">
              <p *ngIf="sealed && savedHfrId" class="text-sm text-gray-700" data-testid="cloud-saved-hfr">HFR ID <span class="font-mono font-medium">{{ savedHfrId }}</span></p>
              <div *ngIf="!(sealed && savedHfrId)" class="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label class="block text-sm font-medium text-gray-700 mb-1" for="cloud-hfr">HFR facility ID</label>
                  <input id="cloud-hfr" class="input input-bordered w-full font-mono" [(ngModel)]="hfrId" placeholder="IN2710000123" maxlength="12" autocomplete="off" />
                </div>
                <div *ngIf="!sealed">
                  <label class="block text-sm font-medium text-gray-700 mb-1" for="cloud-label">Name for this computer</label>
                  <input id="cloud-label" class="input input-bordered w-full" [(ngModel)]="label" placeholder="Reception PC" maxlength="60" />
                </div>
              </div>
              <p class="text-xs text-gray-500 mt-2">{{ sealed ? 'If this HFR ID is paired with another NalamDesk, that one stops reaching ABDM once this one is paired.' : 'If another computer is paired for this HFR ID, it stops working once this one is paired.' }}</p>
              <label class="flex items-start gap-2 cursor-pointer text-xs text-gray-600 mt-3">
                <input type="checkbox" class="mt-0.5" [(ngModel)]="acceptedTerms" data-testid="cloud-link-terms">
                <span>I accept the Terms of Use for NalamDesk Cloud services, such as ABDM and online booking.</span>
              </label>
              <p class="text-xs mt-1 link-primary"><app-legal-links></app-legal-links></p>
              <button type="button" class="btn btn-primary btn-sm mt-3" [disabled]="busy || !hfrId || !(label || sealed) || !acceptedTerms" (click)="request()">Request pairing</button>
            </ng-container>
          </div>

          <!-- Waiting for NalamDesk's call -->
          <div *ngIf="s.state === 'requested'">
            <div class="bg-amber-50 border border-amber-200 rounded p-3 text-sm text-amber-900 mb-3">
              Request sent for <span class="font-mono">{{ s.hfrId }}</span>. NalamDesk will verify the facility and call the contact registered in HFR with an 8-character code.
              <span class="block mt-1">Key check: <span class="font-mono">{{ s.keyFingerprint }}</span> &middot; expires {{ s.requestExpiresAt | date:'medium' }}</span>
            </div>
            <ng-container *ngIf="isAdmin; else adminOnly">
              <label class="block text-sm font-medium text-gray-700 mb-1" for="cloud-code">Pairing code</label>
              <div class="flex flex-wrap gap-2">
                <input id="cloud-code" class="input input-bordered font-mono tracking-widest uppercase w-40" [(ngModel)]="code" placeholder="XXXX-XXXX" maxlength="9" autocomplete="off" />
                <button type="button" class="btn btn-primary btn-sm" [disabled]="busy || !code" (click)="activate()">Pair</button>
                <button type="button" class="btn btn-ghost btn-sm" [disabled]="busy" (click)="cancel()">Cancel request</button>
              </div>
            </ng-container>
          </div>

          <!-- Paired -->
          <div *ngIf="s.state === 'paired'">
            <div class="bg-green-50 border border-green-200 rounded p-3 text-sm text-green-900">
              Paired as <strong>{{ s.label }}</strong> for <span class="font-mono">{{ s.hfrId }}</span> since {{ s.pairedAt | date:'mediumDate' }}.
              <span class="block text-xs mt-1 text-green-800">{{ sealed ? 'To unpair, ask NalamDesk support.' : 'To unpair, ask NalamDesk support, or pair the replacement computer.' }}</span>
            </div>

            <div class="flex flex-wrap items-center gap-3 mt-3 text-sm text-gray-600" data-testid="cloud-mailbox">
              <span>
                <ng-container *ngIf="s.mailbox?.doorbell === 'live'; else polling">New ABDM messages and bookings arrive as they are sent.</ng-container>
                <ng-template #polling>{{ sealed ? 'New messages arrive within a minute while NalamDesk is open on any device. While it is closed everywhere, they wait.' : 'Checking for new messages every 30 minutes.' }}</ng-template>
                <span *ngIf="s.mailbox?.lastCheckedAt as checked" class="text-gray-500"> Last checked {{ checked | date:'shortTime' }}.</span>
              </span>
              <button type="button" class="btn btn-ghost btn-xs" [disabled]="checking" (click)="checkNow()">{{ checking ? 'Checking…' : 'Check now' }}</button>
            </div>

            <div *ngIf="offersBooking" class="mt-4 pt-4 border-t border-gray-100">
              <div class="flex items-center justify-between">
                <div>
                  <h4 class="font-medium text-gray-800">Online booking</h4>
                  <p class="text-sm text-gray-500">List the clinic so patients can request appointments online.</p>
                </div>
                <input type="checkbox" class="toggle toggle-primary" aria-label="Online booking" [checked]="s.listingEnabled" [disabled]="busy || !isAdmin" (change)="toggleListing($event)" />
              </div>
              <div *ngIf="showListingForm" class="grid grid-cols-1 md:grid-cols-3 gap-3 mt-3">
                <input class="input input-bordered input-sm" [(ngModel)]="listing.name" placeholder="Clinic name (public)" maxlength="80" />
                <input class="input input-bordered input-sm" [(ngModel)]="listing.city" placeholder="City" maxlength="40" />
                <input class="input input-bordered input-sm" [(ngModel)]="listing.specialty" placeholder="Specialty (optional)" maxlength="40" />
                <div class="md:col-span-3 flex gap-2">
                  <button type="button" class="btn btn-primary btn-sm" [disabled]="busy || !listing.name || !listing.city" (click)="enableListing()">List clinic</button>
                  <button type="button" class="btn btn-ghost btn-sm" [disabled]="busy" (click)="showListingForm = false">Cancel</button>
                </div>
              </div>
            </div>
          </div>

          <!-- Revoked, or keys unreadable -->
          <div *ngIf="s.state === 'revoked' || s.state === 'keys_unavailable'">
            <div class="bg-red-50 border border-red-200 rounded p-3 text-sm text-red-900 mb-3">
              <ng-container *ngIf="s.state === 'revoked'">{{ sealed ? 'This facility is no longer paired: another NalamDesk was paired for' : 'This computer is no longer paired: another computer was paired for' }} <span class="font-mono">{{ s.hfrId }}</span>, or NalamDesk revoked it.</ng-container>
              <ng-container *ngIf="s.state === 'keys_unavailable'">{{ sealed ? 'The keys for this pairing were kept on a clinic computer that is no longer used. Pair again.' : s.message }}</ng-container>
            </div>
            <button *ngIf="isAdmin; else adminOnly" type="button" class="btn btn-outline btn-sm" [disabled]="busy" (click)="forget()">Start over</button>
          </div>
        </ng-container>
      </ng-container>

      <div *ngIf="isAdmin && facilities.length > 1" class="mt-4 pt-4 border-t border-gray-100" data-testid="cloud-facilities">
        <h4 class="font-medium text-gray-800 mb-2">Pairing by facility</h4>
        <ul class="divide-y divide-gray-100 text-sm">
          <li *ngFor="let f of facilities" class="flex flex-wrap items-center justify-between gap-2 py-2">
            <span>
              <span class="font-medium text-gray-800">{{ f.name || f.code }}</span>
              <span class="text-gray-500"> ({{ f.code }})</span>
              <span *ngIf="f.facilityId === status?.facilityId" class="text-xs text-gray-500"> · current</span>
            </span>
            <span class="text-gray-600">
              <span class="font-mono" *ngIf="f.hfrId">{{ f.hfrId }} · </span>{{ stateLabel(f) }}
            </span>
          </li>
        </ul>
      </div>

      <ng-template #adminOnly><p class="text-sm text-gray-500">Only an admin can change cloud pairing.</p></ng-template>
    </div>
  `
})
export class CloudLinkComponent implements OnInit, OnDestroy {
    readonly sealed = isSealedRecords();
    @Input() isAdmin = false;

    status: CloudStatus | null = null;
    hfrId = '';
    /** Already on the facility, so with sealed records it is not asked for again. */
    savedHfrId = '';
    label = '';
    acceptedTerms = false;
    code = '';
    busy = false;
    checking = false;
    error = '';
    /** Why the clinic computer could not say how things stand. */
    loadError = '';
    showListingForm = false;
    facilities: FacilityCloudStatus[] = [];
    listing = { name: '', city: '', specialty: '' };
    private unsubscribe: () => void = () => undefined;
    /** A clinic computer that was just chosen takes a moment to answer. */
    private retry: ReturnType<typeof setTimeout> | null = null;
    private left = false;

    constructor(private cloud: CloudService, private ngZone: NgZone, @Optional() private data?: DataService,
        @Optional() private auth?: AuthService) { }

    ngOnInit(): void {
        this.unsubscribe = this.cloud.onPairingChanged(() => this.ngZone.run(() => { void this.refresh(); }));
        void this.refresh();
        if (this.sealed && this.isAdmin) void this.fillHfrId();
    }

    /** Already given under Getting started, so it is not asked for again. */
    private async fillHfrId(): Promise<void> {
        const found = await this.data?.invoke<FacilityAdminData>('getFacilityAdmin').catch(() => null);
        const here = signedInFacility(found?.facilities ?? [], this.auth?.getUser()?.facilityId);
        this.ngZone.run(() => {
            this.hfrId ||= here?.abdm_hfr_id ?? '';
            this.savedHfrId = here?.abdm_hfr_id ?? '';
            if (this.sealed) this.label ||= here?.name ?? '';
        });
    }

    /** With sealed records, once it is known how things stand. */
    get shown(): boolean {
        return !this.sealed || !!this.status || !!this.loadError;
    }

    /** False where this build has no booking service. */
    get offersBooking(): boolean {
        return this.status?.offered?.booking !== false;
    }

    ngOnDestroy() {
        this.left = true;
        this.unsubscribe();
        if (this.retry) clearTimeout(this.retry);
        this.retry = null;
    }

    async refresh() {
        try {
            const status = await this.cloud.getStatus();
            this.ngZone.run(() => { this.status = status; this.loadError = ''; });
        } catch (e) {
            this.ngZone.run(() => {
                if (this.sealed) this.loadError = messageOf(e);
                else this.error = messageOf(e);
            });
            // A question still out when the settings were left must not start asking again.
            if (this.sealed && !this.retry && !this.left) {
                this.retry = setTimeout(() => { this.retry = null; void this.refresh(); }, 5000);
            }
        }
        await this.refreshFacilities();
    }

    /** Every facility's pairing, for an admin; an older server without the list shows none. */
    private async refreshFacilities() {
        if (!this.isAdmin || !this.cloud.listFacilities) return;
        try {
            const facilities = await this.cloud.listFacilities();
            this.ngZone.run(() => { this.facilities = Array.isArray(facilities) ? facilities : []; });
        } catch {
            this.ngZone.run(() => { this.facilities = []; });
        }
    }

    stateLabel(facility: FacilityCloudStatus): string {
        const labels: Record<CloudStatus['state'], string> = {
            unpaired: 'Not paired',
            requested: 'Waiting for code',
            paired: facility.listingEnabled ? 'Paired, listed for booking' : 'Paired',
            revoked: 'No longer paired',
            keys_unavailable: 'Pair again'
        };
        return labels[facility.state] ?? facility.state;
    }

    request() {
        return this.run(() => this.cloud.requestPairing(this.hfrId.trim().toUpperCase(), this.label.trim() || 'NalamDesk'));
    }

    async activate() {
        await this.run(() => this.cloud.activatePairing(this.code));
        if (!this.error) this.code = '';
    }

    cancel() {
        return this.run(() => this.cloud.cancelPairing());
    }

    forget() {
        return this.run(() => this.cloud.forgetPairing());
    }

    /** Fetches the cloud mailbox now (the same as Refresh on Online Booking). */
    async checkNow() {
        this.checking = true;
        this.error = '';
        try {
            await this.cloud.syncNow();
        } catch (e) {
            this.ngZone.run(() => { this.error = messageOf(e); });
        } finally {
            this.ngZone.run(() => { this.checking = false; });
            await this.refresh();
        }
    }

    async toggleListing(event: Event) {
        const input = event.target as HTMLInputElement;
        if (input.checked) {
            input.checked = false;
            this.showListingForm = true;
            return;
        }
        await this.run(() => this.cloud.disableListing());
    }

    async enableListing() {
        await this.run(() => this.cloud.enableListing({
            name: this.listing.name.trim(),
            city: this.listing.city.trim(),
            specialty: this.listing.specialty.trim() || undefined
        }));
        if (!this.error) this.showListingForm = false;
    }

    private async run(action: () => Promise<CloudStatus>) {
        this.busy = true;
        this.error = '';
        try {
            const status = await action();
            this.ngZone.run(() => { this.status = status; });
            await this.refreshFacilities();
        } catch (e) {
            this.ngZone.run(() => { this.error = messageOf(e); });
            await this.refresh();
        } finally {
            this.ngZone.run(() => { this.busy = false; });
        }
    }
}

/** Main's errors arrive as "Error invoking remote method 'x': Error: <message>". */
export function messageOf(e: unknown): string {
    const raw = String((e as any)?.message || e || 'Something went wrong.');
    return raw.replace(/^Error invoking remote method '[^']+': (\w*Error: )?/, '');
}
