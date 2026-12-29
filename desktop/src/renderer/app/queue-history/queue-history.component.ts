import { Component, NgZone, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';

import { DataService } from '../services/api.service';
import { localDateISO } from '../../../shared/local-date';
import { sqliteUtc } from '../dashboard/queue-board.component';
import { LoadingValueComponent } from '../shared/components/loading/loading.component';

export interface HistoryRow {
  id: number;
  tokenNo: number | null;
  patientId: number;
  patientName: string;
  urgency: string;
  appointmentId: number | null;
  appointmentTime: string | null;
  visitId: number | null;
  checkInTime: string | null;
  startedAt: string | null;
  completedAt: string | null;
  doctorName: string | null;
}

export interface QueueHistory {
  date: string;
  issued: number;
  completed: HistoryRow[];
}

/** The day before or after a YYYY-MM-DD date, as YYYY-MM-DD. */
export function shiftDay(day: string, delta: number): string {
  const [y, m, d] = day.split('-').map(Number);
  return localDateISO(new Date(y, m - 1, d + delta));
}

/** Whole minutes between two SQLite UTC timestamps, or null. */
export function minutesBetween(from: string | null, to: string | null): number | null {
  const a = sqliteUtc(from);
  const b = sqliteUtc(to);
  if (!a || !b) return null;
  return Math.max(0, Math.round((b.getTime() - a.getTime()) / 60000));
}

/**
 * Consultations completed per day, by daily token number, with a date
 * picker. Read-only: names, times and the doctor, never clinical data.
 */
@Component({
  selector: 'app-queue-history',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink, LoadingValueComponent],
  template: `
    <div class="h-full w-full overflow-y-auto bg-gray-100 p-4 md:p-6">
      <div class="mx-auto w-full max-w-[1200px]">
        <div class="mb-5 flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 class="font-display text-2xl font-bold text-gray-800">Queue history</h1>
            <p class="text-sm text-gray-600">Consultations completed each day, by token number.</p>
          </div>
          <div class="flex items-center gap-1.5">
            <button (click)="step(-1)" class="btn btn-sm btn-ghost btn-square border border-gray-300 bg-white" aria-label="Previous day" data-testid="history-prev">
              <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 18-6-6 6-6"/></svg>
            </button>
            <input type="date" [(ngModel)]="day" (ngModelChange)="load()" [max]="today" aria-label="History day" data-testid="history-date"
                   class="rounded-md border border-gray-300 bg-white px-2.5 py-1.5 text-sm" />
            <button (click)="step(1)" [disabled]="day >= today" class="btn btn-sm btn-ghost btn-square border border-gray-300 bg-white disabled:opacity-40" aria-label="Next day" data-testid="history-next">
              <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>
            </button>
            <button *ngIf="day !== today" (click)="goToday()" class="btn btn-sm btn-ghost border border-gray-300 bg-white">Today</button>
          </div>
        </div>

        <div class="mb-5 grid grid-cols-2 gap-3 md:grid-cols-4">
          <div class="rounded-xl border border-gray-200 bg-white p-4">
            <div class="text-xs font-semibold uppercase tracking-wider text-gray-500">Completed</div>
            <div class="font-display text-3xl font-bold text-blue-700" data-testid="history-completed"><ng-container *ngIf="!loading || history">{{ history?.completed?.length || 0 }}</ng-container><app-loading-value *ngIf="loading && !history"></app-loading-value></div>
          </div>
          <div class="rounded-xl border border-gray-200 bg-white p-4">
            <div class="text-xs font-semibold uppercase tracking-wider text-gray-500">Tokens issued</div>
            <div class="font-display text-3xl font-bold text-gray-800" data-testid="history-issued"><ng-container *ngIf="!loading || history">{{ history?.issued || 0 }}</ng-container><app-loading-value *ngIf="loading && !history"></app-loading-value></div>
          </div>
          <div class="rounded-xl border border-gray-200 bg-white p-4">
            <div class="text-xs font-semibold uppercase tracking-wider text-gray-500">Booked</div>
            <div class="font-display text-3xl font-bold text-gray-800"><ng-container *ngIf="!loading || history">{{ bookedCount }}</ng-container><app-loading-value *ngIf="loading && !history"></app-loading-value></div>
          </div>
          <div class="rounded-xl border border-gray-200 bg-white p-4">
            <div class="text-xs font-semibold uppercase tracking-wider text-gray-500">Avg. consultation</div>
            <div class="font-display text-3xl font-bold text-gray-800">{{ averageMinutes != null ? averageMinutes + ' min' : '-' }}</div>
          </div>
        </div>

        <div class="overflow-hidden rounded-xl border border-gray-200 bg-white shadow-sm">
          <div *ngIf="loading" class="py-10 text-center text-sm text-gray-500">Loading...</div>
          <div *ngIf="!loading && error" class="py-10 text-center text-sm text-red-600">{{ error }}</div>
          <div *ngIf="!loading && !error && (history?.completed?.length || 0) === 0" class="py-10 text-center text-sm text-gray-500" data-testid="history-empty">
            No consultations were completed on {{ dayLabel }}.
          </div>
          <div *ngIf="!loading && !error && (history?.completed?.length || 0) > 0" class="overflow-x-auto">
            <table class="table w-full" data-testid="history-table">
              <thead>
                <tr class="text-xs uppercase tracking-wider text-gray-500">
                  <th class="w-20">Token</th>
                  <th>Patient</th>
                  <th>Came as</th>
                  <th>Checked in</th>
                  <th>Seen</th>
                  <th>Finished</th>
                  <th>Doctor</th>
                </tr>
              </thead>
              <tbody>
                <tr *ngFor="let row of history!.completed; trackBy: trackById" class="hover">
                  <td><span class="font-display text-lg font-bold text-blue-700">#{{ row.tokenNo ?? '-' }}</span></td>
                  <td class="font-semibold text-gray-800">
                    <a [routerLink]="['/patients', row.patientId]" class="hover:text-blue-700 hover:underline">{{ row.patientName }}</a>
                  </td>
                  <td>
                    <span *ngIf="row.appointmentId" class="badge badge-sm border-0 bg-blue-50 text-blue-700">Booked{{ row.appointmentTime ? ' ' + row.appointmentTime : '' }}</span>
                    <span *ngIf="!row.appointmentId" class="badge badge-sm border-0 bg-gray-100 text-gray-600">Walk-in</span>
                  </td>
                  <td class="font-mono text-sm text-gray-600">{{ sqliteUtc(row.checkInTime) | date:'shortTime' }}</td>
                  <td class="font-mono text-sm text-gray-600">{{ sqliteUtc(row.startedAt) | date:'shortTime' }}</td>
                  <td class="font-mono text-sm text-gray-600">
                    {{ sqliteUtc(row.completedAt) | date:'shortTime' }}
                    <span *ngIf="minutesBetween(row.startedAt, row.completedAt) as mins" class="ml-1 text-xs text-gray-500">({{ mins }} min)</span>
                  </td>
                  <td class="text-gray-700">{{ row.doctorName || '-' }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  `
})
export class QueueHistoryComponent implements OnInit {
  today = localDateISO();
  day = this.today;
  history: QueueHistory | null = null;
  loading = false;
  error = '';
  readonly sqliteUtc = sqliteUtc;
  readonly minutesBetween = minutesBetween;

  constructor(private readonly data: DataService, private readonly zone: NgZone) { }

  ngOnInit(): void {
    void this.load();
  }

  get dayLabel(): string {
    const [y, m, d] = this.day.split('-').map(Number);
    return new Date(y, m - 1, d).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  }

  get bookedCount(): number {
    return (this.history?.completed || []).filter((r) => r.appointmentId != null).length;
  }

  get averageMinutes(): number | null {
    const spans = (this.history?.completed || [])
      .map((r) => minutesBetween(r.startedAt, r.completedAt))
      .filter((m): m is number => m != null);
    if (spans.length === 0) return null;
    return Math.round(spans.reduce((a, b) => a + b, 0) / spans.length);
  }

  step(delta: number): void {
    const next = shiftDay(this.day, delta);
    if (next > this.today) return;
    this.day = next;
    void this.load();
  }

  goToday(): void {
    this.today = localDateISO();
    this.day = this.today;
    void this.load();
  }

  async load(): Promise<void> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(this.day || '')) return;
    const day = this.day;
    this.loading = true;
    this.error = '';
    try {
      const history = await this.data.invoke<QueueHistory>('getQueueHistory', day);
      this.zone.run(() => {
        if (day !== this.day) return;
        this.history = history;
      });
    } catch (e: any) {
      this.zone.run(() => {
        this.history = null;
        this.error = e?.message ? `Could not load history: ${e.message}` : 'Could not load history.';
      });
    } finally {
      this.zone.run(() => { this.loading = false; });
    }
  }

  trackById(_: number, row: HistoryRow): number {
    return row.id;
  }
}
