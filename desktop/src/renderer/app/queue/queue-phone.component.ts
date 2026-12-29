import { Component, EventEmitter, Input, Output } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';

import { TranslatePipe } from '../i18n/t.pipe';
import { DialogDirective } from '../shared/directives/dialog.directive';
import { URGENCY, urgencyOf } from '../shared/urgency';
import { minutesSince } from '../shared/wait-time';
import { NextPatientCardComponent } from './next-patient-card.component';
import { LoadingRowsComponent, LoadingValueComponent } from '../shared/components/loading/loading.component';

/**
 * The queue on a phone: the next patient with one button, everyone else as
 * plain rows, and a sheet of actions for whoever is tapped. It only draws and
 * reports; the queue page does the work.
 */
@Component({
  selector: 'app-queue-phone',
  standalone: true,
  imports: [CommonModule, FormsModule, TranslatePipe, DialogDirective, NextPatientCardComponent, LoadingRowsComponent, LoadingValueComponent],
  host: { class: 'block min-h-full bg-gray-100 pb-6' },
  template: `
    <header class="flex items-start justify-between gap-2 bg-white py-3 pl-4 pr-2">
      <div class="min-w-0">
        <h1 class="font-display text-[28px] font-bold leading-9 tracking-tight text-gray-900">{{ 'Queue' | t }}</h1>
        <p class="text-[15px] leading-5 text-gray-600"><ng-container *ngIf="loaded">{{ '{waiting} waiting · {consult} in consultation' | t:{ waiting: waiting.length, consult: consulting.length } }}</ng-container><app-loading-value *ngIf="!loaded"></app-loading-value></p>
      </div>
      <div class="flex flex-none">
        <button type="button" (click)="toggleSearch()" [attr.aria-label]="'Search queue' | t" [attr.aria-expanded]="searching"
                class="btn btn-ghost btn-square h-11 min-h-11 w-11" data-testid="phone-queue-search">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></svg>
        </button>
        <button type="button" (click)="menu = true" [attr.aria-label]="'Queue options' | t" aria-haspopup="dialog"
                class="btn btn-ghost btn-square h-11 min-h-11 w-11" data-testid="phone-queue-options">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="12" cy="5" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="12" cy="19" r="1.8"/></svg>
        </button>
      </div>
    </header>

    <div *ngIf="searching" class="border-t border-gray-200 bg-white px-4 py-2">
      <input type="search" [ngModel]="searchTerm" (ngModelChange)="searchTermChange.emit($event)" [attr.aria-label]="'Search queue' | t"
             [placeholder]="'Search name, mobile, urgency…' | t" autofocus
             class="h-11 w-full rounded-md border border-gray-300 px-3 text-base focus:outline-none focus:ring-2 focus:ring-blue-500">
    </div>

    <section *ngIf="shareTokens.length > 0" class="m-4 rounded-lg border border-blue-200 bg-blue-50 p-3" data-testid="phone-incoming-scans">
      <h2 class="mb-2 text-sm font-bold text-blue-800">{{ 'Incoming Scans' | t }} ({{ shareTokens.length }})</h2>
      <button *ngFor="let t of shareTokens" type="button" (click)="accept.emit(t)" [disabled]="acceptingTokenId != null"
              class="mt-2 block min-h-11 w-full rounded-lg border border-blue-200 bg-white px-3 py-2 text-left text-sm disabled:opacity-50">
        <span class="font-bold text-blue-800">#{{ t.token_no }}</span>
        <span class="ml-1 font-medium text-gray-900">{{ t.patient_name }}</span>
        <span *ngIf="t.abha_address" class="block break-all font-mono text-xs text-blue-700">{{ t.abha_address }}</span>
      </button>
    </section>

    <section *ngIf="consulting.length > 0">
      <h2 class="px-4 pb-2 pt-5 font-display text-base font-bold text-gray-900">{{ 'With the doctor' | t }}</h2>
      <ul class="border-t border-gray-200 bg-white">
        <li *ngFor="let item of consulting; trackBy: trackById"><ng-container *ngTemplateOutlet="row; context: { $implicit: item }"></ng-container></li>
      </ul>
    </section>

    <ng-container *ngIf="next">
      <app-next-patient-card class="mt-3" [item]="next" [action]="action" (primary)="runPrimary(next)" (details)="open(next)"></app-next-patient-card>
    </ng-container>

    <section *ngIf="others.length > 0">
      <h2 class="px-4 pb-2 pt-5 font-display text-base font-bold text-gray-900">{{ 'Waiting' | t }}</h2>
      <ul class="border-t border-gray-200 bg-white">
        <li *ngFor="let item of others; trackBy: trackById"><ng-container *ngTemplateOutlet="row; context: { $implicit: item }"></ng-container></li>
      </ul>
    </section>

    <div *ngIf="loaded && rows.length === 0" class="px-4 py-12 text-center text-[15px] text-gray-600">
      <p class="font-semibold text-gray-900">{{ (total ? 'No patients match' : 'No one is waiting') | t }}</p>
      <p *ngIf="!total" class="mt-1">{{ 'Register a patient or add one from Patients to start the queue.' | t }}</p>
    </div>
    <div *ngIf="!loaded" class="bg-white px-4 py-5"><app-loading-rows></app-loading-rows></div>

    <ng-template #row let-item>
      <button type="button" (click)="open(item)" data-testid="phone-queue-row"
              class="flex min-h-16 w-full gap-3 border-b border-gray-200 px-4 py-3 text-left active:bg-gray-100">
        <span class="w-9 flex-none font-display text-[22px] font-bold leading-6 text-gray-900">{{ item.token_no ?? '-' }}</span>
        <span class="min-w-0 flex-1">
          <span class="block break-words text-base font-semibold text-gray-900">{{ item.patient_name }}</span>
          <span class="block truncate text-sm text-gray-600">{{ '{age} years' | t:{ age: item.age } }}, <span class="lowercase">{{ item.gender | t }}</span><ng-container *ngIf="item.triage_notes">. {{ item.triage_notes }}</ng-container></span>
          <span *ngIf="item.has_abnormal_vitals" class="block text-sm font-semibold text-red-700">{{ 'Abnormal Vitals' | t }}</span>
        </span>
        <span class="flex-none text-right">
          <span *ngIf="minutes(item) !== null" class="block text-sm leading-6 text-gray-600">{{ '{n} min' | t:{ n: minutes(item) } }}</span>
          <span class="block text-[13px] font-semibold" [ngClass]="style(item).text">{{ style(item).label | t }}</span>
        </span>
      </button>
    </ng-template>

    <!-- Actions for one patient -->
    <div *ngIf="sheet as item" appDialog (appDialogClose)="close()" class="fixed inset-0 z-50 flex items-end" data-testid="phone-queue-sheet">
      <div class="absolute inset-0 bg-black/50" (click)="close()"></div>
      <div class="relative max-h-[90vh] w-full overflow-y-auto rounded-t-xl bg-white pb-[max(1rem,env(safe-area-inset-bottom))]">
        <div class="flex items-start gap-4 p-4">
          <span class="min-w-[52px] font-display text-5xl font-bold leading-none tracking-tight">{{ item.token_no ?? '-' }}</span>
          <div class="min-w-0 flex-1">
            <h2 class="break-words font-display text-xl font-bold leading-snug text-gray-900">{{ item.patient_name }}</h2>
            <p class="text-[15px] text-gray-600">{{ '{age} years' | t:{ age: item.age } }}, <span class="lowercase">{{ item.gender | t }}</span>. <span class="font-semibold" [ngClass]="style(item).text">{{ style(item).label | t }}</span></p>
            <p *ngIf="item.triage_notes" class="mt-1 break-words text-[15px] text-gray-900">{{ item.triage_notes }}</p>
          </div>
          <button type="button" (click)="close()" [attr.aria-label]="'Close' | t" class="btn btn-ghost btn-square -mr-2 -mt-2 h-11 min-h-11 w-11">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>
          </button>
        </div>
        <div *ngIf="item.has_abnormal_vitals" class="mx-4 mb-4 rounded-lg border border-red-200 bg-red-50 p-3 text-[15px] text-red-700">
          <p class="font-semibold">{{ 'Abnormal Vitals' | t }}</p>
          <p *ngFor="let alert of item.vitals_alerts" class="text-gray-900">{{ alert }}</p>
        </div>
        <div *ngIf="action" class="px-4 pb-4">
          <button type="button" data-dialog-initial (click)="run(primary)" class="btn btn-primary min-h-12 w-full text-base" data-testid="phone-sheet-primary">
            {{ (action === 'vitals' ? 'Record vitals' : item.active_encounter_id ? 'Resume Consult' : 'Start Consult') | t }}
          </button>
        </div>
        <button *ngIf="action !== 'vitals'" type="button" (click)="run(vitals)" data-testid="phone-sheet-vitals" class="flex !min-h-[54px] w-full items-center border-t border-gray-200 px-4 text-left text-base font-medium">{{ 'Record vitals' | t }}</button>
        <button type="button" (click)="run(triage)" class="flex !min-h-[54px] w-full items-center border-t border-gray-200 px-4 text-left text-base font-medium">{{ 'Triage reassessment' | t }}</button>
        <button type="button" (click)="run(chart)" class="flex !min-h-[54px] w-full items-center border-t border-gray-200 px-4 text-left text-base font-medium">{{ 'Open chart' | t }}</button>
        <button *ngIf="canRemove && item.status !== 'in-consult'" type="button" (click)="run(remove)"
                class="flex min-h-[54px] w-full items-center border-t border-gray-200 px-4 text-left text-base font-medium text-red-700">{{ 'Remove from queue' | t }}</button>
      </div>
    </div>

    <!-- Page options -->
    <div *ngIf="menu" appDialog (appDialogClose)="menu = false" class="fixed inset-0 z-50 flex items-end" [attr.aria-label]="'Queue options' | t">
      <div class="absolute inset-0 bg-black/50" (click)="menu = false"></div>
      <div class="relative w-full rounded-t-xl bg-white pb-[max(1rem,env(safe-area-inset-bottom))] pt-2">
        <button type="button" (click)="menu = false; display.emit()" class="flex !min-h-[54px] w-full items-center px-4 text-left text-base font-medium">{{ 'Waiting-room display' | t }}</button>
        <button type="button" (click)="menu = false; table.emit()" class="flex !min-h-[54px] w-full items-center border-t border-gray-200 px-4 text-left text-base font-medium">{{ 'Show as table' | t }}</button>
      </div>
    </div>
  `
})
export class QueuePhoneComponent {
  /** The rows to show, after any search. */
  @Input() rows: any[] = [];
  /** Everyone queued, searched or not. */
  @Input() total = 0;
  /** False until the first answer: an empty list then says nothing yet. */
  @Input() loaded = true;
  @Input() action: 'consult' | 'vitals' | null = null;
  @Input() canRemove = false;
  @Input() shareTokens: any[] = [];
  @Input() acceptingTokenId: number | null = null;
  @Input() searchTerm = '';
  @Output() searchTermChange = new EventEmitter<string>();
  @Output() consult = new EventEmitter<any>();
  @Output() vitals = new EventEmitter<any>();
  @Output() triage = new EventEmitter<any>();
  @Output() remove = new EventEmitter<any>();
  @Output() chart = new EventEmitter<any>();
  @Output() accept = new EventEmitter<any>();
  @Output() display = new EventEmitter<void>();
  @Output() table = new EventEmitter<void>();

  searching = false;
  menu = false;
  private sheetId: number | null = null;

  /** Kept by id, so a refresh updates the open sheet and closes it when the patient has left. */
  get sheet(): any {
    return this.sheetId == null ? null : this.rows.find((row) => row.id === this.sheetId) ?? null;
  }

  get consulting(): any[] {
    return this.rows.filter((row) => row.status === 'in-consult');
  }

  get waiting(): any[] {
    return this.rows.filter((row) => row.status !== 'in-consult');
  }

  /** The first in line gets the large card; a search shows matches as plain rows. */
  get next(): any {
    return this.searchTerm.trim() ? null : this.waiting[0] ?? null;
  }

  get others(): any[] {
    return this.next ? this.waiting.slice(1) : this.waiting;
  }

  get primary(): EventEmitter<any> {
    return this.action === 'vitals' ? this.vitals : this.consult;
  }

  runPrimary(item: any): void {
    this.primary.emit(item);
  }

  toggleSearch(): void {
    this.searching = !this.searching;
    if (!this.searching) this.searchTermChange.emit('');
  }

  open(item: any): void {
    this.sheetId = item.id;
  }

  close(): void {
    this.sheetId = null;
  }

  run(output: EventEmitter<any>): void {
    const item = this.sheet;
    this.close();
    if (item) output.emit(item);
  }

  style(item: any) {
    return URGENCY[urgencyOf(item?.urgency)];
  }

  minutes(item: any): number | null {
    return minutesSince(item?.check_in_time);
  }

  trackById(_: number, item: any): number {
    return item.id;
  }
}
