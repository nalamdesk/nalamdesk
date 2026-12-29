import { Component, Input } from '@angular/core';
import { CommonModule } from '@angular/common';

import { TranslatePipe } from '../../i18n/t.pipe';
import { DialogDirective } from '../../shared/directives/dialog.directive';
import type { PatientDetailsComponent } from './patient-details.component';
import { LoadingRowsComponent } from '../../shared/components/loading/loading.component';

export type ChartTab = 'summary' | 'visits' | 'medicines' | 'labs' | 'bookings' | 'details' | 'records';

/**
 * A patient's chart on a phone: who they are, one button, the allergy warning,
 * then one tab at a time. The chart page keeps the data, the actions and every
 * dialog; this only draws them. Identifiers are projected into Details.
 */
@Component({
  selector: 'app-patient-chart-phone',
  standalone: true,
  imports: [CommonModule, TranslatePipe, DialogDirective, LoadingRowsComponent],
  host: { class: 'block' },
  template: `
    <header class="bg-white">
      <div class="flex items-center justify-between pl-1 pr-2 pt-1.5">
        <button type="button" (click)="chart.goBack()" class="flex h-11 items-center gap-0.5 px-2 text-base font-medium text-gray-900">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 5-7 7 7 7"/></svg>
          {{ 'Patients' | t }}
        </button>
        <button type="button" (click)="menu = true" [attr.aria-label]="'More actions' | t" aria-haspopup="dialog"
                class="btn btn-ghost btn-square h-11 min-h-11 w-11" data-testid="phone-chart-more">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="12" cy="5" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="12" cy="19" r="1.8"/></svg>
        </button>
      </div>

      <div class="px-4 pb-3.5 pt-1">
        <h1 class="break-words font-display text-[26px] font-bold leading-8 tracking-tight text-gray-900">{{ chart.patient?.name }}</h1>
        <p class="text-[15px] text-gray-600">{{ chart.displayAge }}, <span class="lowercase">{{ chart.patient?.gender ? (chart.patient.gender | t) : '' }}</span><ng-container *ngIf="chart.patient?.mrn">. MRN {{ chart.patient.mrn }}</ng-container></p>
        <div class="mt-3.5 flex gap-2.5 empty:hidden">
          <button *ngIf="treats" type="button" (click)="chart.startConsult()" [disabled]="chart.startingConsult"
                  class="btn btn-primary min-h-12 flex-1 text-base" data-testid="phone-start-consult">{{ 'Start Consultation' | t }}</button>
          <a *ngIf="chart.patient?.mobile" [href]="'tel:' + chart.patient.mobile" [attr.aria-label]="('Call' | t) + ' ' + chart.patient.name"
             class="btn btn-ghost min-h-12 border border-gray-300" [class.flex-1]="!treats">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 3h4l2 5-2.5 1.5a11 11 0 0 0 6 6L16 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 5a2 2 0 0 1 2-2z"/></svg>
          </a>
        </div>
      </div>

      <button *ngIf="chart.safetyContext?.has_active_allergies" type="button" (click)="show('summary')" data-testid="phone-allergy-band"
              class="flex min-h-11 w-full items-center gap-2.5 border-y border-red-200 bg-red-50 px-4 py-2 text-left text-[15px] font-semibold text-red-700">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" class="flex-none"><path d="M12 3 2 20.5h20zM12 10v4.5M12 17.5h.01"/></svg>
        <span class="min-w-0 break-words">{{ 'Allergic to' | t }} {{ allergyNames }}</span>
      </button>

      <div role="tablist" class="flex gap-5 overflow-x-auto border-b border-gray-200 px-4">
        <button *ngFor="let item of tabs; trackBy: trackKey" type="button" role="tab" (click)="show(item.id)" [attr.aria-selected]="current === item.id"
                [attr.data-testid]="'phone-tab-' + item.id"
                class="h-11 flex-none border-b-2 text-[15px]"
                [ngClass]="current === item.id ? 'border-gray-900 font-semibold text-gray-900' : 'border-transparent font-medium text-gray-600'">{{ item.label | t }}</button>
      </div>
    </header>

    <div *ngIf="chart.patient?.merged_into" class="mx-4 mt-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm">
      <p class="font-bold text-amber-800">Merged chart</p>
      <p class="text-gray-700">This record was merged into chart #{{ chart.patient.merged_into }}. Its history moved with it.</p>
      <div class="mt-2 flex flex-wrap gap-2">
        <button type="button" (click)="chart.goToPatient(chart.patient.merged_into)" class="btn btn-ghost min-h-11 border border-gray-300 bg-white">Open surviving chart</button>
        <button *ngIf="treats" type="button" (click)="chart.unmergeChart()" class="btn btn-ghost min-h-11 border border-gray-300 bg-white">Unmerge</button>
      </div>
    </div>
    <div *ngIf="chart.patient?.active === 0" class="mx-4 mt-3 rounded-lg border border-gray-300 bg-white p-3 text-sm">
      <p class="font-bold text-gray-700">Archived chart</p>
      <p class="text-gray-700">Hidden from lists and counts.<ng-container *ngIf="chart.patient.archive_reason"> Reason: {{ chart.patient.archive_reason }}</ng-container></p>
      <button type="button" (click)="chart.unarchivePatient()" class="btn btn-ghost mt-2 min-h-11 border border-gray-300">{{ 'Restore chart' | t }}</button>
    </div>

    <!-- Summary -->
    <ng-container *ngIf="current === 'summary'">
      <div class="flex items-center justify-between px-4 pt-3">
        <h2 class="font-display text-base font-bold">{{ 'Allergies' | t }}</h2>
        <button *ngIf="chart.canMutateSafety" type="button" (click)="chart.openAddAllergyModal()" class="min-h-11 text-sm font-semibold text-blue-700">{{ 'Add' | t }}</button>
      </div>
      <ul class="border-t border-gray-200 bg-white">
        <li *ngFor="let a of chart.allergies" class="flex items-center gap-3 border-b border-gray-200 px-4 py-2.5">
          <div class="min-w-0 flex-1">
            <p class="break-words text-base font-medium">{{ a.substance }}</p>
            <p class="text-sm" [ngClass]="chart.isHighRiskAllergy(a) ? 'font-semibold text-red-700' : 'text-gray-600'">{{ chart.isHighRiskAllergy(a) ? 'High risk' : a.severity }}<ng-container *ngIf="a.reaction">. {{ a.reaction }}</ng-container><ng-container *ngIf="a.status && a.status !== 'active'">. {{ a.status }}</ng-container></p>
          </div>
          <button *ngIf="chart.canMutateSafety" type="button" (click)="chart.deleteAllergy(a.id)" [attr.aria-label]="('Delete' | t) + ' ' + a.substance" class="min-h-11 text-sm font-medium text-gray-600">{{ 'Delete' | t }}</button>
        </li>
        <li *ngIf="chart.loaded && chart.safetyContext && chart.allergies.length === 0" class="border-b border-gray-200 px-4 py-3 text-[15px] text-gray-600">{{ 'No allergies recorded' | t }}</li>
        <li *ngIf="chart.loaded && !chart.safetyContext" class="border-b border-gray-200 px-4 py-3 text-[15px] text-gray-600">{{ 'Unavailable' | t }}</li>
        <li *ngIf="!chart.loaded" class="border-b border-gray-200 px-4 py-4"><app-loading-rows [rows]="2"></app-loading-rows></li>
      </ul>

      <div class="flex items-center justify-between px-4 pt-3">
        <h2 class="font-display text-base font-bold">{{ 'Problems' | t }}</h2>
        <button *ngIf="chart.canMutateSafety" type="button" (click)="chart.openAddConditionModal()" class="min-h-11 text-sm font-semibold text-blue-700">{{ 'Add' | t }}</button>
      </div>
      <ul class="border-t border-gray-200 bg-white">
        <li *ngFor="let c of chart.conditions" class="flex items-center gap-3 border-b border-gray-200 px-4 py-2.5">
          <div class="min-w-0 flex-1">
            <p class="break-words text-base font-medium">{{ c.condition_name }}</p>
            <p class="text-sm text-gray-600"><ng-container *ngIf="c.onset_date">{{ c.onset_date | date:'MMM y' }}</ng-container><ng-container *ngIf="c.clinical_status && c.clinical_status !== 'active'"> {{ c.clinical_status }}</ng-container></p>
          </div>
          <button *ngIf="chart.canMutateSafety" type="button" (click)="chart.deleteCondition(c.id)" [attr.aria-label]="('Delete' | t) + ' ' + c.condition_name" class="min-h-11 text-sm font-medium text-gray-600">{{ 'Delete' | t }}</button>
        </li>
        <li *ngIf="chart.loaded && chart.conditions.length === 0" class="border-b border-gray-200 px-4 py-3 text-[15px] text-gray-600">{{ 'No problems recorded' | t }}</li>
        <li *ngIf="!chart.loaded" class="border-b border-gray-200 px-4 py-4"><app-loading-rows [rows]="2"></app-loading-rows></li>
      </ul>

      <h2 class="px-4 pb-2 pt-5 font-display text-base font-bold">{{ 'Current medicines' | t }}</h2>
      <ul class="border-t border-gray-200 bg-white">
        <li *ngFor="let m of currentMedicines" class="border-b border-gray-200 px-4 py-2.5">
          <p class="break-words text-base font-medium">{{ m.medicine_name }}</p>
          <p class="text-sm text-gray-600">{{ dose(m) }}</p>
        </li>
        <li *ngIf="chart.loaded && currentMedicines.length === 0" class="border-b border-gray-200 px-4 py-3 text-[15px] text-gray-600">{{ 'No current medicines' | t }}</li>
        <li *ngIf="!chart.loaded" class="border-b border-gray-200 px-4 py-4"><app-loading-rows [rows]="2"></app-loading-rows></li>
      </ul>

      <div class="flex items-baseline justify-between px-4 pb-2 pt-5">
        <h2 class="font-display text-base font-bold">{{ 'Last vitals' | t }}</h2>
        <span *ngIf="chart.vitals?.effective_time" class="text-sm text-gray-600">{{ chart.vitals.effective_time | date:'d MMM y' }}</span>
      </div>
      <div class="border-y border-gray-200 bg-white px-4 py-3">
        <dl *ngIf="chart.hasVitalsToDisplay(chart.vitals); else noVitals" class="flex flex-wrap gap-x-6 gap-y-2">
          <div><dt class="text-[13px] text-gray-600">BP</dt><dd class="font-display text-lg font-bold">{{ chart.hasBp(chart.vitals) ? chart.vitals.systolic_bp + '/' + chart.vitals.diastolic_bp : '--' }}</dd></div>
          <div><dt class="text-[13px] text-gray-600">Pulse</dt><dd class="font-display text-lg font-bold">{{ chart.isVitalPresent(chart.vitals.pulse) ? chart.vitals.pulse : '--' }}</dd></div>
          <div><dt class="text-[13px] text-gray-600">Temp</dt><dd class="font-display text-lg font-bold">{{ chart.isVitalPresent(chart.vitals.temperature) ? chart.vitals.temperature + ' ' + (chart.vitals.units?.temperature || '°F') : '--' }}</dd></div>
          <div><dt class="text-[13px] text-gray-600">Weight</dt><dd class="font-display text-lg font-bold">{{ chart.isVitalPresent(chart.vitals.weight) ? chart.vitals.weight + ' ' + (chart.vitals.units?.weight || 'kg') : '--' }}</dd></div>
        </dl>
        <ng-template #noVitals><p *ngIf="chart.loaded" class="text-[15px] text-gray-600">{{ 'No vitals recorded' | t }}</p></ng-template>
      </div>
    </ng-container>

    <!-- Visits -->
    <ul *ngIf="current === 'visits'" class="mt-3 border-t border-gray-200 bg-white">
      <li *ngFor="let v of chart.visits" class="flex items-center gap-3 border-b border-gray-200 pr-4">
        <button type="button" (click)="chart.viewVisit(v)" class="min-h-16 min-w-0 flex-1 py-2.5 pl-4 text-left" data-testid="phone-visit-row">
          <span class="block text-base font-semibold">{{ v.date | date:'mediumDate' }}</span>
          <span class="block break-words text-sm text-gray-600">{{ v.diagnosis || 'No diagnosis' }}</span>
        </button>
        <button *ngIf="chart.canMutateSafety" type="button" (click)="chart.deleteVisit(v.id)" [attr.aria-label]="('Delete' | t) + ' ' + (v.date | date:'mediumDate')" class="min-h-11 text-sm font-medium text-gray-600">{{ 'Delete' | t }}</button>
      </li>
      <li *ngIf="chart.loaded && chart.visits.length === 0" class="border-b border-gray-200 px-4 py-6 text-center text-[15px] text-gray-600">{{ 'No visits yet' | t }}</li>
      <li *ngIf="!chart.loaded" class="border-b border-gray-200 px-4 py-4"><app-loading-rows [rows]="2"></app-loading-rows></li>
    </ul>

    <!-- Medicines -->
    <ng-container *ngIf="current === 'medicines'">
      <div class="flex justify-end px-4 pt-2">
        <button *ngIf="chart.canMutateSafety" type="button" (click)="chart.openAddMedicationModal()" class="min-h-11 text-sm font-semibold text-blue-700">{{ 'Add Medication' | t }}</button>
      </div>
      <ul class="border-t border-gray-200 bg-white">
        <li *ngFor="let m of chart.medications" class="flex items-center gap-3 border-b border-gray-200 px-4 py-2.5">
          <div class="min-w-0 flex-1">
            <p class="break-words text-base font-medium">{{ m.medicine_name }}</p>
            <p class="text-sm text-gray-600">{{ dose(m) }}</p>
            <p class="text-sm text-gray-600">{{ m.status }}<ng-container *ngIf="m.start_date">. {{ m.start_date }}<ng-container *ngIf="m.end_date"> – {{ m.end_date }}</ng-container></ng-container></p>
          </div>
          <button *ngIf="chart.canMutateSafety" type="button" (click)="chart.deleteMedication(m.id)" [attr.aria-label]="('Delete' | t) + ' ' + m.medicine_name" class="min-h-11 text-sm font-medium text-gray-600">{{ 'Delete' | t }}</button>
        </li>
        <li *ngIf="chart.loaded && chart.medications.length === 0" class="border-b border-gray-200 px-4 py-6 text-center text-[15px] text-gray-600">{{ 'No medicines recorded' | t }}</li>
        <li *ngIf="!chart.loaded" class="border-b border-gray-200 px-4 py-4"><app-loading-rows [rows]="2"></app-loading-rows></li>
      </ul>
    </ng-container>

    <!-- Bookings -->
    <ng-container *ngIf="current === 'bookings'">
      <ng-container *ngFor="let group of bookingGroups; trackBy: trackKey">
        <h2 class="px-4 pb-2 pt-5 font-display text-base font-bold">{{ group.label | t }}</h2>
        <ul class="border-t border-gray-200 bg-white">
          <li *ngFor="let a of group.rows" class="border-b border-gray-200 px-4 py-2.5">
            <p class="text-base font-medium">{{ a.date | date:'mediumDate' }} · {{ a.time || '--:--' }}</p>
            <p class="break-words text-sm text-gray-600">{{ a.status }}<ng-container *ngIf="a.reason">. {{ a.reason }}</ng-container></p>
          </li>
          <li *ngIf="chart.loaded && group.rows.length === 0" class="border-b border-gray-200 px-4 py-3 text-[15px] text-gray-600">{{ group.empty | t }}</li>
        </ul>
      </ng-container>
    </ng-container>

    <!-- Details -->
    <ng-container *ngIf="current === 'details'">
      <ng-container *ngIf="chart.currentUser?.role !== 'nurse'">
        <h2 class="px-4 pb-2 pt-5 font-display text-base font-bold">{{ 'Health ID' | t }}</h2>
        <div class="flex min-h-16 items-center gap-3 border-y border-gray-200 bg-white px-4 py-2.5">
          <div class="min-w-0 flex-1">
            <p class="text-sm text-gray-600">{{ chart.profileService?.mode() === 'international' ? 'MRN' : 'ABHA' }}</p>
            <p class="break-all text-base font-medium">{{ chart.profileService?.mode() === 'international' ? (chart.patient?.mrn || '—') : (chart.patient?.abha_address || ('Not linked' | t)) }}</p>
          </div>
          <button *ngIf="chart.hasAbdm && chart.profileService?.mode() !== 'international'" type="button" (click)="chart.showAbhaModal = true"
                  class="btn btn-ghost min-h-11 border border-gray-300" data-testid="phone-link-abha">{{ (chart.patient?.abha_address ? 'Manage' : 'Link') | t }}</button>
        </div>
      </ng-container>

      <div class="flex items-center justify-between px-4 pt-3">
        <h2 class="font-display text-base font-bold">{{ 'Contact' | t }}</h2>
        <button type="button" (click)="chart.openEditModal()" class="min-h-11 text-sm font-semibold text-blue-700">{{ 'Edit' | t }}</button>
      </div>
      <dl class="border-t border-gray-200 bg-white">
        <div class="border-b border-gray-200 px-4 py-2.5"><dt class="text-sm text-gray-600">{{ 'Mobile Number' | t }}</dt><dd class="text-base font-medium">{{ chart.patient?.mobile || '—' }}</dd></div>
        <div class="border-b border-gray-200 px-4 py-2.5"><dt class="text-sm text-gray-600">{{ 'Address' | t }}</dt><dd class="break-words text-base font-medium">{{ chart.patient?.address || '—' }}</dd></div>
        <div class="border-b border-gray-200 px-4 py-2.5"><dt class="text-sm text-gray-600">{{ 'Blood group' | t }}</dt><dd class="text-base font-medium">{{ chart.patient?.blood_group || '—' }}</dd></div>
      </dl>
      <div class="p-4"><ng-content></ng-content></div>
    </ng-container>

    <div *ngIf="menu" appDialog (appDialogClose)="menu = false" class="fixed inset-0 z-50 flex items-end" [attr.aria-label]="'More actions' | t">
      <div class="absolute inset-0 bg-black/50" (click)="menu = false"></div>
      <div class="relative w-full rounded-t-xl bg-white pb-[max(1rem,env(safe-area-inset-bottom))] pt-2">
        <button type="button" (click)="menu = false; chart.openEditModal()" class="flex !min-h-[54px] w-full items-center px-4 text-left text-base font-medium">{{ 'Edit' | t }}</button>
        <button *ngIf="treats" type="button" (click)="menu = false; chart.openMergeModal()" class="flex !min-h-[54px] w-full items-center border-t border-gray-200 px-4 text-left text-base font-medium">{{ 'Merge' | t }}</button>
        <button type="button" (click)="menu = false; chart.loadData()" class="flex !min-h-[54px] w-full items-center border-t border-gray-200 px-4 text-left text-base font-medium">{{ 'Refresh' | t }}</button>
        <button *ngIf="chart.patient?.active !== 0 && canArchive" type="button" (click)="menu = false; chart.askArchivePatient()"
                class="flex min-h-[54px] w-full items-center border-t border-gray-200 px-4 text-left text-base font-medium text-red-700">{{ 'Archive chart' | t }}</button>
      </div>
    </div>
  `
})
export class PatientChartPhoneComponent {
  @Input({ required: true }) chart!: PatientDetailsComponent;

  menu = false;
  private tab: ChartTab = 'summary';

  get tabs(): { id: ChartTab; label: string }[] {
    return [
      { id: 'summary', label: 'Summary' },
      { id: 'visits', label: 'Visits' },
      { id: 'medicines', label: 'Medicines' },
      { id: 'labs', label: 'Labs' },
      { id: 'bookings', label: 'Bookings' },
      { id: 'details', label: 'Details' },
      ...(this.chart.hasAbdm ? [{ id: 'records' as const, label: 'External' }] : [])
    ];
  }

  /** Lab results and outside records are the chart's own panels, so its tab decides those. */
  get current(): ChartTab {
    if (this.chart.activeTab === 'labs') return 'labs';
    if (this.chart.activeTab === 'external') return 'records';
    return this.tab;
  }

  show(tab: ChartTab): void {
    this.tab = tab;
    if (tab === 'records') void this.chart.openExternalTab();
    else this.chart.activeTab = tab === 'labs' ? 'labs' : 'visits';
  }

  get treats(): boolean {
    const role = this.chart.currentUser?.role;
    return role === 'admin' || role === 'doctor';
  }

  get canArchive(): boolean {
    return this.treats || this.chart.currentUser?.role === 'receptionist';
  }

  get allergyNames(): string {
    return this.chart.sortedAllergies
      .map((a) => this.chart.isHighRiskAllergy(a) ? `${a.substance} (high risk)` : a.substance)
      .join(', ');
  }

  get currentMedicines(): any[] {
    return this.chart.safetyContext?.active_medications || [];
  }

  /** These lists are rebuilt on every pass: without this a tap could land on a button being replaced. */
  trackKey(_: number, item: { id?: string; label: string }): string {
    return item.id ?? item.label;
  }

  dose(medicine: any): string {
    return [medicine?.dosage, medicine?.frequency].filter(Boolean).join(', ');
  }

  get bookingGroups() {
    return [
      { label: 'Upcoming', empty: 'No upcoming bookings', rows: this.chart.upcomingAppointments },
      { label: 'History', empty: 'No past bookings', rows: this.chart.pastAppointments }
    ];
  }
}
