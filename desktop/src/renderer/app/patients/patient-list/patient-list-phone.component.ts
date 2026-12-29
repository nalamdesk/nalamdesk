import { Component, ElementRef, EventEmitter, Input, Output, ViewChild } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';

import { TranslatePipe } from '../../i18n/t.pipe';
import { DialogDirective } from '../../shared/directives/dialog.directive';
import { LoadMoreComponent } from '../../shared/components/load-more/load-more.component';
import { LoadingRowsComponent, LoadingValueComponent } from '../../shared/components/loading/loading.component';

/**
 * Patients on a phone: search, then plain rows. A tap opens the chart and the
 * one button on a row adds the patient to the queue. It only draws and
 * reports; the patients page does the work.
 */
@Component({
  selector: 'app-patient-list-phone',
  standalone: true,
  imports: [CommonModule, FormsModule, TranslatePipe, DialogDirective, LoadMoreComponent, LoadingRowsComponent, LoadingValueComponent],
  host: { class: 'block min-h-full bg-gray-100 pb-6' },
  template: `
    <header class="flex items-start justify-between gap-2 bg-white px-4 py-3">
      <div class="min-w-0">
        <h1 class="font-display text-[28px] font-bold leading-9 tracking-tight text-gray-900">{{ 'Patients' | t }}</h1>
        <p class="text-[15px] leading-5 text-gray-600"><ng-container *ngIf="total || !loading">{{ (searchQuery ? '{n} matching' : showArchived ? '{n} including archived' : '{n} registered') | t:{ n: total } }}</ng-container><app-loading-value *ngIf="loading && !total"></app-loading-value></p>
      </div>
      <button type="button" (click)="add.emit()" class="btn btn-primary min-h-11 flex-none gap-1.5 bg-blue-600" data-testid="phone-add-patient">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>
        {{ 'Add patient' | t }}
      </button>
    </header>

    <div class="flex items-center gap-1 border-b border-gray-200 bg-white pb-3 pl-4 pr-2">
      <input #searchBox type="search" [ngModel]="searchQuery" (ngModelChange)="search.emit($event)" [attr.aria-label]="'Search patients' | t"
             [placeholder]="'Name, mobile or MRN' | t" data-testid="phone-patient-search"
             class="h-11 min-w-0 flex-1 rounded-md border border-gray-300 px-3 text-base focus:outline-none focus:ring-2 focus:ring-blue-500">
      <button type="button" (click)="menu = true" [attr.aria-label]="'List options' | t" aria-haspopup="dialog"
              class="btn btn-ghost btn-square h-11 min-h-11 w-11 flex-none" data-testid="phone-patient-options">
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M4 7h16M7 12h10M10 17h4"/></svg>
      </button>
    </div>

    <div *ngIf="selecting" class="flex items-center justify-between gap-2 px-4 py-2">
      <span class="text-sm text-gray-600">{{ '{n} selected' | t:{ n: selected.length } }}</span>
      <span class="flex gap-2">
        <button *ngIf="selected.length > 0" type="button" (click)="deleteSelected.emit()" class="btn btn-error min-h-11 text-white">{{ 'Delete' | t }}</button>
        <button type="button" (click)="toggleSelect.emit()" class="btn btn-ghost min-h-11 border border-gray-300 bg-white">{{ 'Done' | t }}</button>
      </span>
    </div>

    <ul *ngIf="patients.length > 0" class="mt-3 border-t border-gray-200 bg-white">
      <li *ngFor="let p of patients; trackBy: trackById" class="flex items-center gap-3 border-b border-gray-200 pr-4" data-testid="phone-patient-row">
        <button type="button" (click)="tap.emit(p)" [attr.aria-pressed]="selecting ? isSelected(p) : null"
                class="flex min-h-16 min-w-0 flex-1 items-center gap-3 py-2.5 pl-4 text-left active:bg-gray-100">
          <span *ngIf="selecting" class="flex h-5 w-5 flex-none items-center justify-center rounded border text-xs font-bold"
                [ngClass]="isSelected(p) ? 'border-blue-600 bg-blue-600 text-white' : 'border-gray-400 bg-white'">{{ isSelected(p) ? '✓' : '' }}</span>
          <span class="min-w-0 flex-1">
            <span class="block break-words text-base font-semibold text-gray-900">{{ p.name }}</span>
            <span class="block text-sm text-gray-600">{{ p.age }}, <span class="lowercase">{{ p.gender | t }}</span>. {{ p.mobile }}</span>
            <span *ngIf="p.active === 0" class="block break-words text-sm text-gray-600">{{ 'Archived' | t }}<ng-container *ngIf="p.archive_reason">. {{ p.archive_reason }}</ng-container></span>
          </span>
        </button>
        <ng-container *ngIf="!selecting">
          <button *ngIf="p.active === 0; else queueing" type="button" (click)="restore.emit(p)"
                  class="btn btn-ghost min-h-11 flex-none border border-gray-300 bg-white">{{ 'Restore' | t }}</button>
          <ng-template #queueing>
            <span *ngIf="p.inQueue; else addButton" class="flex-none text-sm font-semibold text-green-700">{{ 'In Queue' | t }}</span>
            <ng-template #addButton>
              <button type="button" (click)="enqueue.emit(p)" [attr.aria-label]="('Add to Queue' | t) + ': ' + p.name"
                      class="btn btn-ghost btn-square h-11 min-h-11 w-11 flex-none border border-gray-300 bg-white" data-testid="phone-add-to-queue">
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M3 6h13M3 12h9M3 18h7M18 12v8M14 16h8"/></svg>
              </button>
            </ng-template>
          </ng-template>
        </ng-container>
      </li>
    </ul>

    <p *ngIf="patients.length === 0 && !loading" class="px-4 py-12 text-center text-[15px] text-gray-600">{{ 'No patients found' | t }}</p>

    <div *ngIf="loading && patients.length === 0" class="mt-3 border-y border-gray-200 bg-white px-4 py-5"><app-loading-rows></app-loading-rows></div>

    <div class="px-4 pt-3"><app-load-more [shown]="patients.length" [total]="total" [loading]="loading" (more)="more.emit()"></app-load-more></div>

    <div *ngIf="menu" appDialog (appDialogClose)="menu = false" class="fixed inset-0 z-50 flex items-end" [attr.aria-label]="'List options' | t">
      <div class="absolute inset-0 bg-black/50" (click)="menu = false"></div>
      <div class="relative w-full rounded-t-xl bg-white pb-[max(1rem,env(safe-area-inset-bottom))] pt-2">
        <button type="button" (click)="menu = false; archived.emit()" [attr.aria-pressed]="showArchived"
                class="flex min-h-[54px] w-full items-center justify-between px-4 text-left text-base font-medium">
          {{ 'Show archived' | t }}<span *ngIf="showArchived" class="text-blue-700" aria-hidden="true">✓</span>
        </button>
        <button type="button" (click)="menu = false; table.emit()" class="flex !min-h-[54px] w-full items-center border-t border-gray-200 px-4 text-left text-base font-medium">{{ 'Show as table' | t }}</button>
        <button *ngIf="canSelect && !selecting" type="button" (click)="menu = false; toggleSelect.emit()"
                class="flex min-h-[54px] w-full items-center border-t border-gray-200 px-4 text-left text-base font-medium">{{ 'Select' | t }}</button>
      </div>
    </div>
  `
})
export class PatientListPhoneComponent {
  @Input() patients: any[] = [];
  @Input() total = 0;
  @Input() loading = false;
  @Input() searchQuery = '';
  @Input() showArchived = false;
  /** Admins pick several to delete. */
  @Input() canSelect = false;
  @Input() selecting = false;
  @Input() selected: any[] = [];
  @Output() search = new EventEmitter<string>();
  @Output() add = new EventEmitter<void>();
  @Output() tap = new EventEmitter<any>();
  @Output() enqueue = new EventEmitter<any>();
  @Output() restore = new EventEmitter<any>();
  @Output() archived = new EventEmitter<void>();
  @Output() table = new EventEmitter<void>();
  @Output() toggleSelect = new EventEmitter<void>();
  @Output() deleteSelected = new EventEmitter<void>();
  @Output() more = new EventEmitter<void>();

  @ViewChild('searchBox') private searchBox?: ElementRef<HTMLInputElement>;

  menu = false;

  focusSearch(): void {
    this.searchBox?.nativeElement.focus();
  }

  isSelected(patient: any): boolean {
    return this.selected.some((p) => p?.id === patient?.id);
  }

  trackById(_: number, patient: any): number {
    return patient.id;
  }
}
