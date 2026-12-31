import { Component, EventEmitter, Input, NgZone, OnDestroy, OnInit, Output, inject } from '@angular/core';
import { CommonModule, DatePipe } from '@angular/common';
import { Router, RouterLink } from '@angular/router';

import { DataService } from '../services/api.service';
import { AuthService } from '../services/auth.service';
import { LiveEventsService } from '../services/live-events.service';
import { DialogService } from '../shared/services/dialog.service';
import { DoctorPickService } from '../shared/services/doctor-pick.service';
import { QueueCountService } from '../shared/services/queue-count.service';
import { I18nService } from '../i18n/i18n.service';
import { TranslatePipe } from '../i18n/t.pipe';
import { FacilitySwitcherComponent } from '../shared/components/facility-switcher/facility-switcher.component';
import { VitalsFormComponent } from '../visits/vitals/vitals-form.component';
import { NextPatientCardComponent } from '../queue/next-patient-card.component';
import { queuePrimaryAction, startConsultation } from '../queue/start-consult';
import { localDateISO } from '../../../shared/local-date';
import type { QueueBoard } from './queue-board.component';
import { NotificationBellComponent } from '../shared/components/notification-bell/notification-bell.component';
import { LoadingRowsComponent } from '../shared/components/loading/loading.component';

/**
 * Home on a phone: who is next and the one button for them, how the day is
 * going, and the next appointments. Banners from the dashboard are projected
 * under the heading.
 */
@Component({
  selector: 'app-home-phone',
  standalone: true,
  imports: [CommonModule, DatePipe, RouterLink, TranslatePipe, FacilitySwitcherComponent, NotificationBellComponent, VitalsFormComponent, NextPatientCardComponent, LoadingRowsComponent],
  host: { class: 'block min-h-full bg-gray-100 pb-6' },
  template: `
    <header class="flex items-start justify-between gap-2 bg-white py-3 pl-4 pr-2">
      <div class="min-w-0">
        <h1 class="font-display text-2xl font-bold leading-8 tracking-tight text-gray-900">{{ 'Good {time}, {name}' | t:{ time: (timeOfDay | t), name: name } }}</h1>
        <p class="text-[15px] leading-5 text-gray-600">{{ today | date:'EEEE, d MMMM' }}</p>
        <app-facility-switcher></app-facility-switcher>
      </div>
      <app-notification-bell class="ml-auto flex-none"></app-notification-bell>
      <button type="button" (click)="searchPatients()" [attr.aria-label]="'Search patients' | t" class="btn btn-ghost btn-square h-11 min-h-11 w-11 flex-none">
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></svg>
      </button>
    </header>

    <ng-content></ng-content>

    <section *ngIf="consulting.length > 0">
      <h2 class="px-4 pb-2 pt-5 font-display text-base font-bold text-gray-900">{{ 'With the doctor' | t }}</h2>
      <ul class="border-t border-gray-200 bg-white">
        <li *ngFor="let item of consulting" class="flex items-center gap-3 border-b border-gray-200 px-4 py-2.5">
          <span class="w-9 flex-none font-display text-[22px] font-bold">{{ item.token_no ?? '-' }}</span>
          <span class="min-w-0 flex-1 break-words text-base font-semibold">{{ item.patient_name }}</span>
          <button *ngIf="action === 'consult' && item.active_encounter_id" type="button" (click)="consult(item)"
                  class="btn btn-ghost min-h-11 border border-gray-300 text-blue-700">{{ 'Resume Consult' | t }}</button>
        </li>
      </ul>
    </section>

    <section>
      <div class="flex items-center justify-between px-4 pb-1 pt-3">
        <h2 class="font-display text-base font-bold text-gray-900">{{ 'Next patient' | t }}</h2>
        <a routerLink="/queue" class="flex min-h-11 items-center text-sm font-semibold text-blue-700">{{ 'Open queue' | t }}</a>
      </div>
      <app-next-patient-card *ngIf="next; else nobody" [item]="next" [action]="action" (primary)="primary(next)" (details)="openQueue()"></app-next-patient-card>
      <ng-template #nobody>
        <p *ngIf="queueLoaded" class="border-y border-gray-200 bg-white px-4 py-5 text-[15px] text-gray-600">{{ 'No one is waiting' | t }}</p>
        <div *ngIf="!queueLoaded" class="border-y border-gray-200 bg-white px-4 py-5"><app-loading-rows [rows]="2"></app-loading-rows></div>
      </ng-template>
    </section>

    <section *ngIf="board" data-testid="phone-today">
      <h2 class="px-4 pb-2 pt-5 font-display text-base font-bold text-gray-900">{{ 'Today' | t }}</h2>
      <div class="border-y border-gray-200 bg-white px-4 py-3.5">
        <dl class="flex">
          <div class="flex-1"><dd class="font-display text-[28px] font-bold leading-9">{{ board.issued }}</dd><dt class="text-sm text-gray-600">{{ 'tokens' | t }}</dt></div>
          <div class="flex-1"><dd class="font-display text-[28px] font-bold leading-9">{{ board.completed.length }}</dd><dt class="text-sm text-gray-600">{{ 'seen' | t }}</dt></div>
          <div class="flex-1"><dd class="font-display text-[28px] font-bold leading-9">{{ board.waiting.length }}</dd><dt class="text-sm text-gray-600">{{ 'waiting' | t }}</dt></div>
        </dl>
        <div class="mt-3 h-1.5 overflow-hidden rounded-full bg-gray-200" aria-hidden="true">
          <div class="h-full bg-gray-900" [style.width.%]="seenPercent"></div>
        </div>
      </div>
    </section>

    <section>
      <div class="flex items-center justify-between px-4 pb-1 pt-3">
        <h2 class="font-display text-base font-bold text-gray-900">{{ 'Next appointments' | t }}</h2>
        <a routerLink="/appointments" class="flex min-h-11 items-center text-sm font-semibold text-blue-700">{{ 'See all' | t }}</a>
      </div>
      <ul class="border-t border-gray-200 bg-white">
        <li *ngFor="let a of appointments" class="flex items-center gap-3 border-b border-gray-200 px-4 py-3">
          <span class="w-16 flex-none font-display text-base font-bold tabular-nums">{{ a.time }}</span>
          <span class="min-w-0 flex-1">
            <span class="block break-words text-base font-semibold">{{ a.patient_name }}</span>
            <span class="block text-sm" [ngClass]="a.status === 'booked' ? 'text-orange-800' : 'text-gray-600'">{{ a.status === 'booked' ? ('To confirm' | t) : (a.reason || ('Confirmed' | t)) }}</span>
          </span>
        </li>
        <li *ngIf="appointmentsLoaded && appointments.length === 0" class="border-b border-gray-200 px-4 py-4 text-[15px] text-gray-600">{{ 'No more appointments today' | t }}</li>
        <li *ngIf="!appointmentsLoaded && appointments.length === 0" class="border-b border-gray-200 px-4 py-4"><app-loading-rows [rows]="2"></app-loading-rows></li>
      </ul>
    </section>

    <ul class="mt-5 border-t border-gray-200 bg-white empty:hidden" *ngIf="requests > 0 || collected !== null">
      <li *ngIf="requests > 0">
        <a routerLink="/online-booking" class="flex min-h-[54px] items-center justify-between gap-3 border-b border-gray-200 px-4 text-base font-medium">
          {{ 'Online Requests' | t }}<span class="text-sm font-semibold text-blue-700">{{ requests }}</span>
        </a>
      </li>
      <li *ngIf="collected !== null">
        <a routerLink="/payments" class="flex min-h-[54px] items-center justify-between gap-3 border-b border-gray-200 px-4 text-base font-medium">
          {{ 'Daily Collection' | t }}<span class="text-sm font-semibold tabular-nums text-gray-900">₹{{ collected }}</span>
        </a>
      </li>
    </ul>

    <app-vitals-form *ngIf="vitalsFor" (closeDialog)="vitalsFor = null" (vitalsSaved)="vitalsFor = null"
      [patientId]="vitalsFor.patient_id" [queueEntryId]="vitalsFor.id" [visitId]="vitalsFor.active_encounter_id || null">
    </app-vitals-form>
  `
})
export class HomePhoneComponent implements OnInit, OnDestroy {
  @Input() name = '';
  @Input() timeOfDay = '';
  /** Online booking requests waiting; 0 hides the row. */
  @Input() requests = 0;
  /** Today's takings, or null for roles that do not see money. */
  @Input() collected: number | null = null;
  /** The queue changed here, so the dashboard's own numbers are stale. */
  @Output() changed = new EventEmitter<void>();

  private readonly data = inject(DataService);
  private readonly router = inject(Router);
  private readonly auth = inject(AuthService);
  private readonly zone = inject(NgZone);
  private readonly dialog = inject(DialogService);
  private readonly i18n = inject(I18nService);
  private readonly doctorPick = inject(DoctorPickService);
  private readonly queueCount = inject(QueueCountService);
  private readonly live = inject(LiveEventsService);

  today = new Date();
  queue: any[] = [];
  board: QueueBoard | null = null;
  appointments: any[] = [];
  queueLoaded = false;
  appointmentsLoaded = false;
  vitalsFor: any = null;

  private readonly startRequestIds = new Map<number, string>();
  private pollId: ReturnType<typeof setInterval> | null = null;
  private stopEvents: (() => void) | null = null;

  ngOnInit(): void {
    void this.load();
    this.stopEvents = this.live.watch(['queue', 'appointments'], () => void this.load());
    this.pollId = setInterval(() => void this.load(), 30_000);
  }

  ngOnDestroy(): void {
    if (this.pollId) clearInterval(this.pollId);
    this.stopEvents?.();
  }

  get action(): 'consult' | 'vitals' | null {
    return queuePrimaryAction(this.auth.getUser()?.role);
  }

  get consulting(): any[] {
    return this.queue.filter((q) => q.status === 'in-consult');
  }

  get next(): any {
    return this.queue.find((q) => q.status === 'waiting') ?? null;
  }

  get seenPercent(): number {
    return this.board?.issued ? Math.round((this.board.completed.length / this.board.issued) * 100) : 0;
  }

  private loadSeq = 0;

  /** Each read stands alone: one a role may not make leaves the rest showing. */
  async load(): Promise<void> {
    const seq = ++this.loadSeq;
    const now = new Date();
    const clock = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    const read = async <T>(method: string, apply: (value: T) => void, done: () => void, ...args: unknown[]) => {
      try {
        const value = await this.data.invoke<T>(method, ...args);
        // A slow answer must not overwrite what a later refresh showed.
        if (seq !== this.loadSeq) return;
        this.zone.run(() => { apply(value); done(); });
      } catch (e) {
        console.error(`[Home] ${method} failed`, e);
        if (seq === this.loadSeq) this.zone.run(() => done());
      }
    };
    await Promise.all([
      read<any[]>('getQueue', (rows) => { this.queue = rows || []; }, () => { this.queueLoaded = true; }),
      read<QueueBoard>('getQueueBoard', (board) => { this.board = board || null; }, () => undefined),
      read<any[]>('getAppointments', (rows) => {
        this.today = now;
        this.appointments = (rows || [])
          .filter((a) => (a.status === 'booked' || a.status === 'confirmed') && String(a.time ?? '') >= clock)
          .slice(0, 3);
      }, () => { this.appointmentsLoaded = true; }, localDateISO())
    ]);
  }

  primary(item: any): void {
    if (this.action === 'vitals') this.vitalsFor = item;
    else void this.consult(item);
  }

  async consult(item: any): Promise<void> {
    await startConsultation(item, {
      data: this.data,
      router: this.router,
      dialog: this.dialog,
      auth: this.auth,
      doctorPick: this.doctorPick,
      tr: (text) => this.i18n.t(text),
      startRequestIds: this.startRequestIds,
      refresh: async () => {
        await this.queueCount.refresh();
        this.changed.emit();
      }
    });
  }

  openQueue(): void {
    void this.router.navigate(['/queue']);
  }

  searchPatients(): void {
    void this.router.navigate(['/patients'], { queryParams: { focus: String(Date.now()) } });
  }
}
