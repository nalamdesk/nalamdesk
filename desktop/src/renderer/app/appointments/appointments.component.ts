import { Component, HostListener, OnInit, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { DataService } from '../services/api.service';
import { AuthService } from '../services/auth.service';
import { DialogService } from '../shared/services/dialog.service';
import { ToastService } from '../shared/services/toast.service';
import { canCheckIn } from '../shared/services/appointment-rules';
import { queuedMessage } from '../shared/services/queue-messages';
import { I18nService } from '../i18n/i18n.service';
import { ReasonDialogComponent } from '../shared/components/reason-dialog/reason-dialog.component';
import { TranslatePipe } from '../i18n/t.pipe';
import { DialogDirective } from '../shared/directives/dialog.directive';
import { WhatsappButtonComponent } from '../shared/components/whatsapp-button/whatsapp-button.component';
import { sqliteUtc } from '../dashboard/queue-board.component';
import { isPhone } from '../shared/phone';

interface DayRow {
    id: number;
    patient_id: number;
    patient_name: string;
    patient_mobile: string;
    date: string;
    time: string;
    reason: string;
    status: string;
    status_reason?: string;
    original_date?: string;
    original_time?: string;
    queue_entry_id?: number;
    visit_id?: number;
    token_no?: number | null;
}

/** The page is in English; days and times are written the Indian way. */
const LOCALE = 'en-IN';
type BookingAction = 'reschedule' | 'history' | 'no-show' | 'cancel';
const MENU_WIDTH = 208;

const STATUS_LABELS: Record<string, string> = {
    proposed: 'Requested',
    booked: 'To confirm',
    confirmed: 'Confirmed',
    arrived: 'Checked in',
    fulfilled: 'Seen',
    cancelled: 'Cancelled',
    'no-show': 'No-show'
};

@Component({
    selector: 'app-appointments',
    standalone: true,
    imports: [CommonModule, FormsModule, ReasonDialogComponent, DialogDirective, TranslatePipe, WhatsappButtonComponent],
    template: `
    <div class="h-full w-full overflow-y-auto bg-gray-100" [ngClass]="phone() ? 'p-0' : 'p-4 md:p-6'" (scroll)="closeMenu()">
      <div class="pb-6" *ngIf="phone()">
        <header class="flex items-start justify-between gap-2 bg-white px-4 pt-3">
          <div class="min-w-0">
            <h1 class="font-display text-[28px] font-bold leading-9 tracking-tight text-gray-900">{{ 'Appointments' | t }}</h1>
            <div class="flex items-center gap-3">
              <label class="relative flex min-h-11 items-center gap-1 text-[15px] text-gray-600">
                {{ monthLabel }}
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
                <input #pick type="date" [ngModel]="day" (ngModelChange)="choose($event)" (click)="showPicker(pick)" aria-label="Appointment day"
                       class="absolute inset-0 h-full w-full opacity-0">
              </label>
              <button type="button" *ngIf="!isToday" (click)="goToday()" class="min-h-11 text-sm font-semibold text-blue-700">{{ 'Today' | t }}</button>
            </div>
          </div>
          <button type="button" (click)="openCreate()" class="btn btn-primary min-h-11 flex-none gap-1.5" data-testid="phone-book">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>
            {{ 'Book' | t }}
          </button>
        </header>

        <div class="flex gap-0.5 border-b border-gray-200 bg-white px-2 pb-3 pt-1" role="group" aria-label="Week">
          <button type="button" *ngFor="let d of week; trackBy: trackDay" (click)="choose(d.day)" [attr.aria-pressed]="d.day === day" [attr.aria-label]="d.label"
                  class="flex h-16 min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-lg"
                  [ngClass]="d.day === day ? 'bg-slate-900 text-white' : 'text-gray-900'">
            <span class="text-[13px] font-medium" [class.text-gray-600]="d.day !== day">{{ d.weekday }}</span>
            <span class="font-display text-lg font-bold leading-6">{{ d.date }}</span>
            <span class="h-1.5 w-1.5 rounded-full" [ngClass]="!booked.has(d.day) ? '' : d.day === day ? 'bg-white' : 'bg-gray-500'"></span>
          </button>
        </div>

        <div class="px-4 pb-2 pt-4">
          <h2 class="font-display text-base font-bold text-gray-900">{{ dayTitle }}</h2>
          <p *ngIf="rows.length" class="text-sm text-gray-600">{{ summary }}</p>
        </div>

        <p *ngIf="rows.length === 0" class="border-y border-gray-200 bg-white px-4 py-10 text-center text-[15px] text-gray-600">{{ (loading ? 'Loading…' : 'No bookings for this day') | t }}</p>

        <ul *ngIf="rows.length" class="border-t border-gray-200 bg-white">
          <li *ngFor="let r of rows; trackBy: trackRow" class="border-b border-gray-200 px-4 py-2.5" data-testid="appointment-row">
            <div class="flex items-center gap-3">
              <button type="button" (click)="sheetRow = r" class="flex min-h-12 min-w-0 flex-1 items-center gap-3 text-left" data-testid="appointment-more">
                <span class="w-14 flex-none">
                  <span class="block font-display text-lg font-bold leading-6 tabular-nums">{{ clock(r.time)[0] }}</span>
                  <span class="block text-[13px] text-gray-600">{{ clock(r.time)[1] }}</span>
                </span>
                <span class="min-w-0 flex-1">
                  <span class="block break-words text-base font-semibold" [ngClass]="isClosed(r) ? 'text-gray-600' : 'text-gray-900'">{{ r.patient_name || 'Unknown patient' }}</span>
                  <span class="block break-words text-sm" [ngClass]="r.status === 'booked' ? 'text-orange-800' : 'text-gray-600'">{{ r.status === 'confirmed' ? (r.reason || (statusLabel(r.status) | t)) : (statusLabel(r.status) | t) }}<ng-container *ngIf="r.token_no != null">. Token {{ r.token_no }}</ng-container></span>
                </span>
              </button>
              <button type="button" *ngIf="nextAction(r) as action" (click)="runNext(r)"
                      class="btn btn-ghost min-h-11 w-24 flex-none border border-gray-300 bg-white px-1">{{ action | t }}</button>
            </div>

            <div *ngIf="linkingId === r.id" class="mt-2 border-t border-gray-200 pt-2 text-sm text-gray-600">
              <div *ngIf="(linkCandidates[r.id] || []).length === 0">No finished, unlinked visits for this patient yet</div>
              <div *ngFor="let v of linkCandidates[r.id]" class="flex items-center justify-between gap-2 py-1">
                <span class="min-w-0">Visit #{{ v.id }} · {{ historyTime(v.started_at || v.created_at) }} · {{ v.diagnosis || 'no diagnosis' }}</span>
                <button type="button" (click)="fulfill(r, v)" [disabled]="linkingBusy" class="btn btn-ghost min-h-11 border border-gray-300 text-blue-700">Link</button>
              </div>
            </div>

            <div *ngIf="expandedId === r.id" class="mt-2 space-y-1 border-t border-gray-200 pt-2 text-sm text-gray-600" data-testid="appointment-history">
              <div class="flex items-center justify-between gap-2">
                <h3 class="text-xs font-semibold text-gray-900">History</h3>
                <button type="button" (click)="toggleHistory(r)" class="btn btn-ghost min-h-11 text-gray-600">Hide</button>
              </div>
              <div *ngIf="(history[r.id] || []).length === 0">No history yet</div>
              <div *ngFor="let h of history[r.id]">
                <span class="tabular-nums">{{ historyTime(h.created_at) }}</span> ·
                <span class="text-gray-900">{{ statusLabel(h.to_status) }}</span>
                <span *ngIf="h.actor_name"> by {{ h.actor_name }}</span>
                <span *ngIf="h.reason"> · {{ h.reason }}</span>
              </div>
              <div *ngIf="r.status_reason">Reason: {{ r.status_reason }}</div>
            </div>
          </li>
        </ul>
      </div>

      <div *ngIf="sheetRow as r" appDialog (appDialogClose)="sheetRow = null" class="fixed inset-0 z-50 flex items-end" data-testid="phone-booking-sheet">
        <div class="absolute inset-0 bg-black/50" (click)="sheetRow = null"></div>
        <div class="relative max-h-[90vh] w-full overflow-y-auto rounded-t-xl bg-white pb-[max(1rem,env(safe-area-inset-bottom))]">
          <div class="flex items-start justify-between gap-2 p-4">
            <div class="min-w-0">
              <h2 class="break-words font-display text-xl font-bold leading-snug text-gray-900">{{ r.patient_name || 'Unknown patient' }}</h2>
              <p class="text-[15px] text-gray-600">{{ timeLabel(r.time) }}. {{ statusLabel(r.status) | t }}</p>
              <p class="break-words text-[15px] text-gray-900">{{ r.reason || 'No reason recorded' }}</p>
              <p *ngIf="r.original_date || r.original_time" class="text-sm text-gray-600">Moved from {{ shortDate(r.original_date) }} {{ r.original_time ? timeLabel(r.original_time) : '' }}</p>
              <a *ngIf="r.patient_mobile" [href]="'tel:' + r.patient_mobile" class="inline-flex min-h-11 items-center text-[15px] font-semibold text-blue-700">{{ r.patient_mobile }}</a>
            </div>
            <button type="button" (click)="sheetRow = null" aria-label="Close" class="btn btn-ghost btn-square -mr-2 -mt-2 h-11 min-h-11 w-11">
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>
            </button>
          </div>
          <div class="px-4 pb-3 empty:hidden" *ngIf="canMessage(r)">
            <app-whatsapp-button [phone]="r.patient_mobile" [date]="r.date" [time]="r.time" [clinic]="clinicName"></app-whatsapp-button>
          </div>
          <button type="button" *ngIf="canReschedule(r)" (click)="sheetAction('reschedule')" class="flex !min-h-[54px] w-full items-center border-t border-gray-200 px-4 text-left text-base font-medium">Reschedule</button>
          <button type="button" (click)="sheetAction('history')" class="flex !min-h-[54px] w-full items-center border-t border-gray-200 px-4 text-left text-base font-medium">{{ expandedId === r.id ? 'Hide history' : 'View history' }}</button>
          <button type="button" *ngIf="canNoShow(r)" (click)="sheetAction('no-show')" class="flex !min-h-[54px] w-full items-center border-t border-gray-200 px-4 text-left text-base font-medium">Mark no-show</button>
          <button type="button" *ngIf="canCancel(r)" (click)="sheetAction('cancel')" class="flex !min-h-[54px] w-full items-center border-t border-gray-200 px-4 text-left text-base font-medium text-red-700">Cancel booking</button>
        </div>
      </div>

      <div class="mx-auto w-full max-w-[1100px]" *ngIf="!phone()">
        <div class="mb-4 flex flex-wrap items-center justify-between gap-3">
          <h1 class="mr-auto font-display text-2xl font-bold text-gray-900">Appointments</h1>
          <div class="order-last flex w-full items-center gap-1.5 md:order-none md:w-auto">
              <button type="button" (click)="step(-1)" aria-label="Previous day" data-testid="appointments-prev"
                      class="btn btn-sm btn-ghost btn-square border border-gray-300 bg-white max-md:h-11 max-md:w-11">
                <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 18-6-6 6-6"/></svg>
              </button>
              <input type="date" [(ngModel)]="day" (ngModelChange)="load()" aria-label="Appointment day"
                     class="h-8 min-w-0 max-md:h-11 max-md:flex-1 rounded-md border border-gray-300 bg-white px-2.5 text-sm" />
              <button type="button" (click)="step(1)" aria-label="Next day" data-testid="appointments-next"
                      class="btn btn-sm btn-ghost btn-square border border-gray-300 bg-white max-md:h-11 max-md:w-11">
                <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>
              </button>
              <button type="button" *ngIf="!isToday" (click)="goToday()"
                      class="btn btn-sm btn-ghost border border-gray-300 bg-white max-md:h-11">Today</button>
          </div>
          <button type="button" (click)="openCreate()" class="btn btn-sm btn-primary max-md:h-11">+ Book</button>
        </div>

        <section class="rounded-lg border border-gray-200 bg-white shadow-sm" aria-labelledby="appointments-day">
          <div class="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-b border-gray-200 px-4 py-3">
            <h2 id="appointments-day" class="font-display text-base font-semibold text-gray-900">{{ dayTitle }}</h2>
            <p *ngIf="rows.length" class="text-sm text-gray-600" data-testid="appointments-summary">{{ summary }}</p>
          </div>

          <div *ngIf="rows.length === 0" class="px-4 py-12 text-center text-sm text-gray-600">
            {{ loading ? 'Loading…' : 'No bookings for this day' }}
          </div>

          <ul *ngIf="rows.length" class="divide-y divide-gray-200">
            <li *ngFor="let r of rows; trackBy: trackRow" class="px-4 py-3" data-testid="appointment-row">
              <div class="grid grid-cols-[4.75rem_minmax(0,1fr)] gap-x-3 gap-y-1 lg:grid-cols-[5rem_minmax(0,1fr)_auto] lg:items-center lg:gap-x-4 xl:grid-cols-[5rem_minmax(0,1fr)_9rem_auto]">
                <div class="row-span-2 xl:row-span-1">
                  <div class="text-sm font-semibold tabular-nums" [class.text-gray-900]="!isClosed(r)" [class.text-gray-600]="isClosed(r)">{{ timeLabel(r.time) }}</div>
                  <div *ngIf="r.token_no != null" class="text-xs tabular-nums text-gray-600" title="Today's token number">Token {{ r.token_no }}</div>
                </div>

                <div class="min-w-0">
                  <div class="truncate text-sm font-semibold" [class.text-gray-900]="!isClosed(r)" [class.text-gray-600]="isClosed(r)">{{ r.patient_name || 'Unknown patient' }}</div>
                  <div class="text-sm text-gray-600">{{ r.reason || 'No reason recorded' }}<span *ngIf="r.patient_mobile" class="tabular-nums"> · {{ r.patient_mobile }}</span></div>
                  <div *ngIf="r.original_date || r.original_time" class="text-xs text-gray-600">
                    Moved from {{ shortDate(r.original_date) }} {{ r.original_time ? timeLabel(r.original_time) : '' }}
                  </div>
                </div>

                <div class="text-sm lg:col-start-2 xl:col-start-auto" [class.text-gray-900]="r.status === 'booked'" [class.font-medium]="r.status === 'booked'"
                     [class.text-gray-600]="r.status !== 'booked'">{{ statusLabel(r.status) }}</div>

                <div class="col-span-2 mt-1 flex items-center gap-2 lg:col-span-1 lg:col-start-3 lg:row-span-2 lg:row-start-1 lg:mt-0 lg:justify-end xl:col-start-auto xl:row-span-1 xl:row-start-auto">
                  <div class="empty:hidden lg:empty:block lg:w-28">
                    <button type="button" *ngIf="nextAction(r) as action" (click)="runNext(r)"
                            class="btn btn-sm btn-ghost w-full flex-nowrap whitespace-nowrap border border-gray-300 bg-white font-medium text-blue-700 max-md:h-11">{{ action }}</button>
                  </div>
                  <div class="empty:hidden lg:empty:block lg:w-32">
                    <app-whatsapp-button *ngIf="canMessage(r)" [compact]="true" [phone]="r.patient_mobile" [date]="r.date" [time]="r.time" [clinic]="clinicName"></app-whatsapp-button>
                  </div>
                  <button type="button" (click)="openMenu(r, $event)" aria-haspopup="menu" [attr.aria-expanded]="menu?.row?.id === r.id"
                          [attr.aria-label]="'More actions for ' + (r.patient_name || 'this booking')" data-testid="appointment-more"
                          class="btn btn-sm btn-ghost btn-square ml-auto text-gray-600 max-md:h-11 max-md:w-11 lg:ml-0">
                    <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>
                  </button>
                </div>
              </div>

              <div *ngIf="linkingId === r.id" class="mt-3 border-t border-gray-200 pt-2 text-sm text-gray-600 lg:ml-24">
                <div *ngIf="(linkCandidates[r.id] || []).length === 0">No finished, unlinked visits for this patient yet</div>
                <div *ngFor="let v of linkCandidates[r.id]" class="flex items-center justify-between gap-2 py-1">
                  <span class="min-w-0">Visit #{{ v.id }} · {{ historyTime(v.started_at || v.created_at) }} · {{ v.diagnosis || 'no diagnosis' }}</span>
                  <button type="button" (click)="fulfill(r, v)" [disabled]="linkingBusy" class="btn btn-sm btn-ghost border border-gray-300 text-blue-700 disabled:opacity-50 max-md:h-11">Link</button>
                </div>
              </div>

              <div *ngIf="expandedId === r.id" class="mt-3 space-y-1 border-t border-gray-200 pt-2 text-sm text-gray-600 lg:ml-24" data-testid="appointment-history">
                <div class="flex items-center justify-between gap-2">
                  <h3 class="text-xs font-semibold text-gray-900">History</h3>
                  <button type="button" (click)="toggleHistory(r)" class="btn btn-xs btn-ghost text-gray-600 max-md:h-11">Hide</button>
                </div>
                <div *ngIf="(history[r.id] || []).length === 0">No history yet</div>
                <div *ngFor="let h of history[r.id]">
                  <span class="tabular-nums">{{ historyTime(h.created_at) }}</span> ·
                  <span class="text-gray-900">{{ statusLabel(h.to_status) }}</span>
                  <span *ngIf="h.actor_name"> by {{ h.actor_name }}</span>
                  <span *ngIf="h.reason"> · {{ h.reason }}</span>
                </div>
                <div *ngIf="r.status_reason">Reason: {{ r.status_reason }}</div>
              </div>
            </li>
          </ul>
        </section>
      </div>

      <ng-container *ngIf="menu">
        <div class="fixed inset-0 z-40" (click)="closeMenu()"></div>
        <div role="menu" aria-label="Booking actions" (keydown)="onMenuKey($event)" data-testid="appointment-menu"
             class="fixed z-50 w-52 rounded-lg border border-gray-200 bg-white py-1 shadow-lg"
             [style.left.px]="menu.x" [style.top.px]="menu.y">
          <button type="button" role="menuitem" *ngIf="canReschedule(menu.row)" (click)="menuAction('reschedule')"
                  class="block w-full px-4 py-2 text-left text-sm text-gray-900 hover:bg-gray-50 focus:bg-gray-100 max-md:min-h-11">Reschedule</button>
          <button type="button" role="menuitem" (click)="menuAction('history')"
                  class="block w-full px-4 py-2 text-left text-sm text-gray-900 hover:bg-gray-50 focus:bg-gray-100 max-md:min-h-11">{{ expandedId === menu.row.id ? 'Hide history' : 'View history' }}</button>
          <button type="button" role="menuitem" *ngIf="canNoShow(menu.row)" (click)="menuAction('no-show')"
                  class="block w-full px-4 py-2 text-left text-sm text-gray-900 hover:bg-gray-50 focus:bg-gray-100 max-md:min-h-11">Mark no-show</button>
          <button type="button" role="menuitem" *ngIf="canCancel(menu.row)" (click)="menuAction('cancel')"
                  class="block w-full border-t border-gray-200 px-4 py-2 text-left text-sm text-red-700 hover:bg-gray-50 focus:bg-gray-100 max-md:min-h-11">Cancel booking</button>
        </div>
      </ng-container>

      <div *ngIf="showCreate" appDialog (appDialogClose)="closeCreate()" class="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
        <div class="bg-white rounded-lg w-full max-w-md shadow-xl overflow-hidden">
          <div class="px-6 py-4 border-b bg-gray-50">
            <h2 class="text-lg font-bold text-gray-800">{{ rescheduling ? 'Reschedule booking' : 'Book appointment' }}</h2>
          </div>
          <div class="p-6 space-y-3" *ngIf="!rescheduling">
            <input [attr.aria-label]="'Search patient by name or mobile' | t" [(ngModel)]="form.patientQuery" (ngModelChange)="searchPatients()" placeholder="Search patient by name or mobile"
                   class="w-full border p-2 rounded text-sm outline-none focus:ring-2 focus:ring-blue-500" />
            <div *ngIf="patientHits.length > 0" class="border rounded max-h-32 overflow-y-auto text-sm">
              <button *ngFor="let p of patientHits" (click)="pickPatient(p)" class="block w-full text-left px-3 py-1.5 hover:bg-blue-50">
                {{ p.name }} <span class="text-gray-500 text-xs">{{ p.mobile }}</span>
              </button>
            </div>
            <p *ngIf="form.patientId" class="text-xs text-green-700">Patient #{{ form.patientId }} selected</p>
          </div>
          <div class="p-6 space-y-3">
            <div class="grid grid-cols-2 gap-2">
              <input type="date" [attr.aria-label]="'Appointment date' | t" [(ngModel)]="form.date" (ngModelChange)="checkConflicts()" class="border p-2 rounded text-sm" />
              <input type="time" [attr.aria-label]="'Appointment time' | t" [(ngModel)]="form.time" (ngModelChange)="checkConflicts()" class="border p-2 rounded text-sm" />
            </div>
            <input [attr.aria-label]="'Reason for visit (optional)' | t" [(ngModel)]="form.reason" placeholder="Reason for visit (optional)" class="w-full border p-2 rounded text-sm" />
            <div *ngIf="conflicts.length > 0" class="rounded border border-amber-200 bg-amber-50 p-2 text-xs text-amber-800">
              {{ conflicts.length }} overlapping booking(s). Saving proceeds as an explicit override.
            </div>
          </div>
          <div class="px-6 py-3 border-t bg-gray-50 flex justify-end gap-2">
            <button (click)="closeCreate()" class="px-4 py-2 text-sm text-gray-600 hover:bg-gray-200 rounded border bg-white">Cancel</button>
            <button (click)="saveBooking()" [disabled]="(!rescheduling && !form.patientId) || !form.date || !form.time || saving"
                    class="px-4 py-2 text-sm text-white font-medium rounded bg-blue-600 hover:bg-blue-700 disabled:opacity-50">{{ saving ? 'Saving…' : 'Save' }}</button>
          </div>
        </div>
      </div>

      <app-reason-dialog
        [open]="showReasonDialog"
        [title]="reasonTitle"
        message="Recorded in history and audit with your name."
        placeholder="Reason (required)"
        [confirmText]="reasonTarget === 'cancelled' ? 'Cancel booking' : 'Mark no-show'"
        (decided)="onReasonDecided($event)">
      </app-reason-dialog>
    </div>
  `
})
export class AppointmentsComponent implements OnInit {
    private dataService: DataService = inject(DataService);
    private authService: AuthService = inject(AuthService, { optional: true }) as any;
    private dialogService = inject(DialogService, { optional: true } as any) as any;
    private toastService = inject(ToastService, { optional: true } as any) as ToastService | null;
    private i18n = inject(I18nService, { optional: true } as any) as I18nService | null;
    readonly canCheckIn = canCheckIn;

    /** Clinic-local day (YYYY-MM-DD): UTC dates open on the wrong day abroad. */
    day = localDay();
    rows: DayRow[] = [];
    loading = false;
    clinicName = '';
    expandedId: number | null = null;
    history: Record<number, any[]> = {};

    showCreate = false;
    saving = false;
    rescheduling: DayRow | null = null;
    form = { patientQuery: '', patientId: null as number | null, date: '', time: '', reason: '' };
    patientHits: any[] = [];
    conflicts: any[] = [];

    showReasonDialog = false;
    reasonTitle = '';
    reasonTarget: 'cancelled' | 'no-show' = 'cancelled';
    reasonRow: DayRow | null = null;

    menu: { row: DayRow; x: number; y: number } | null = null;
    private menuTrigger: HTMLElement | null = null;

    linkingId: number | null = null;
    linkCandidates: Record<number, any[]> = {};
    linkingBusy = false;

    private loadSeq = 0;
    private searchSeq = 0;
    private conflictSeq = 0;

    ngOnInit() {
        void this.load();
        void this.loadClinicName();
    }

    // -- Phone layout: a week of days to tap, and a sheet for one booking ----
    sheetRow: DayRow | null = null;
    /** First day of the strip; it moves only when a day outside it is chosen. */
    private weekStart = localDay();
    /** Days of the strip that have a booking still standing. */
    booked = new Set<string>();

    phone(): boolean {
        return isPhone();
    }

    get week(): { day: string; weekday: string; date: number; label: string }[] {
        const start = parseDay(this.weekStart) ?? new Date();
        return Array.from({ length: 7 }, (_, i) => {
            const date = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
            return {
                day: localDay(date),
                weekday: date.toLocaleDateString(LOCALE, { weekday: 'short' }),
                date: date.getDate(),
                label: date.toLocaleDateString(LOCALE, { weekday: 'long', day: 'numeric', month: 'long' })
            };
        });
    }

    get monthLabel(): string {
        return (parseDay(this.day) ?? new Date()).toLocaleDateString(LOCALE, { month: 'long', year: 'numeric' });
    }

    /** "4:00" and "pm", stacked in the row. */
    clock(time: string | undefined): string[] {
        return time ? this.timeLabel(time).split(/\s/) : ['-', ''];
    }

    choose(day: string): void {
        if (!day) return;
        this.day = day;
        void this.load();
    }

    showPicker(input: HTMLInputElement): void {
        try { input.showPicker?.(); } catch { /* the browser opens it itself */ }
    }

    trackDay(_: number, d: { day: string }): string {
        return d.day;
    }

    private weekSeq = 0;

    private async loadWeek(): Promise<void> {
        const seq = ++this.weekSeq;
        if (!this.week.some((d) => d.day === this.day)) this.weekStart = this.day;
        const days = this.week.map((d) => d.day);
        const found = await Promise.all(days.map(async (day) => {
            try {
                const rows = await this.dataService.invoke<any[]>('getAppointments', day);
                return (rows || []).some((r) => !this.isClosed(r)) ? day : null;
            } catch {
                return null;
            }
        }));
        // The week may have changed while these were being read.
        if (seq === this.weekSeq) this.booked = new Set(found.filter((day): day is string => !!day));
    }

    private async loadClinicName(): Promise<void> {
        try {
            const settings = await this.dataService.invoke<any>('getPublicSettings');
            this.clinicName = settings?.clinic_name || '';
        } catch {
            // The message then leaves the clinic's name out.
        }
    }

    /** A confirmation or reminder only makes sense for a booking still ahead. */
    canMessage(r: DayRow): boolean {
        return (r.status === 'booked' || r.status === 'confirmed') && r.date >= localDay();
    }

    get isToday(): boolean {
        return this.day === localDay();
    }

    /** "Tomorrow · Friday, 25 December": the day in words, whatever the input's format. */
    get dayTitle(): string {
        const date = parseDay(this.day);
        if (!date) return 'Choose a day';
        const long = date.toLocaleDateString(LOCALE, { weekday: 'long', day: 'numeric', month: 'long' });
        const now = new Date();
        const near = ([[-1, 'Yesterday'], [0, 'Today'], [1, 'Tomorrow']] as const).find(([offset]) =>
            localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset)) === this.day);
        return near ? `${near[1]} · ${long}` : long;
    }

    get summary(): string {
        const c = new Map<string, number>();
        for (const r of this.rows) c.set(r.status, (c.get(r.status) || 0) + 1);
        const parts = [...c].map(([status, n]) => `${n} ${this.statusLabel(status).toLowerCase()}`);
        return `${this.rows.length} ${this.rows.length === 1 ? 'booking' : 'bookings'}: ${parts.join(', ')}`;
    }

    step(delta: number): void {
        const date = parseDay(this.day) ?? new Date();
        this.day = localDay(new Date(date.getFullYear(), date.getMonth(), date.getDate() + delta));
        void this.load();
    }

    goToday(): void {
        this.day = localDay();
        void this.load();
    }

    statusLabel(status: string): string {
        return STATUS_LABELS[status] ?? status;
    }

    timeLabel(time: string | undefined): string {
        const match = /^(\d{1,2}):(\d{2})/.exec(time ?? '');
        if (!match) return 'No time';
        return new Date(2000, 0, 1, Number(match[1]), Number(match[2])).toLocaleTimeString(LOCALE, { hour: 'numeric', minute: '2-digit' });
    }

    shortDate(day: string | undefined): string {
        return parseDay(day)?.toLocaleDateString(LOCALE, { day: 'numeric', month: 'short' }) ?? '';
    }

    /** SQLite writes UTC without saying so. */
    historyTime(value: string | undefined): string {
        const date = sqliteUtc(value);
        return date ? date.toLocaleString(LOCALE, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : '';
    }

    /** Cancelled and missed bookings stay listed, but step back. */
    isClosed(r: DayRow): boolean {
        return r.status === 'cancelled' || r.status === 'no-show';
    }

    /** The one thing reception most likely does next with this booking. */
    nextAction(r: DayRow): 'Confirm' | 'Check in' | 'Link visit' | null {
        if (r.status === 'booked') return 'Confirm';
        if (canCheckIn(r.status)) return 'Check in';
        return this.canFulfill(r) ? 'Link visit' : null;
    }

    async runNext(r: DayRow): Promise<void> {
        const action = this.nextAction(r);
        if (action === 'Confirm') await this.transition(r, 'confirmed');
        else if (action === 'Check in') await this.checkIn(r);
        else if (action === 'Link visit') await this.toggleLink(r);
    }

    canNoShow(r: DayRow): boolean {
        return r.status === 'confirmed' || r.status === 'arrived';
    }

    openMenu(r: DayRow, event: Event): void {
        const trigger = event.currentTarget as HTMLElement;
        const rect = trigger.getBoundingClientRect();
        const items = [this.canReschedule(r), true, this.canNoShow(r), this.canCancel(r)].filter(Boolean).length;
        const height = items * (window.innerWidth < 768 ? 44 : 36) + 10;
        const below = rect.bottom + 4;
        this.menuTrigger = trigger;
        this.menu = {
            row: r,
            x: Math.max(8, rect.right - MENU_WIDTH),
            y: below + height > window.innerHeight ? Math.max(8, rect.top - height - 4) : below
        };
        setTimeout(() => document.querySelector<HTMLElement>('[data-testid="appointment-menu"] [role="menuitem"]')?.focus());
    }

    /** Focus goes back to the row's button, so a dialog opened next returns there too. */
    @HostListener('window:resize')
    closeMenu(): void {
        if (!this.menu) return;
        this.menu = null;
        this.menuTrigger?.focus({ preventScroll: true });
    }

    onMenuKey(event: KeyboardEvent): void {
        if (event.key === 'Escape' || event.key === 'Tab') {
            event.preventDefault();
            this.closeMenu();
            return;
        }
        const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
        if (!step) return;
        event.preventDefault();
        const items = Array.from((event.currentTarget as HTMLElement).querySelectorAll<HTMLElement>('[role="menuitem"]'));
        const at = items.indexOf(document.activeElement as HTMLElement);
        items[(at + step + items.length) % items.length]?.focus();
    }

    async menuAction(action: BookingAction): Promise<void> {
        const row = this.menu?.row;
        this.closeMenu();
        if (row) await this.act(row, action);
    }

    async sheetAction(action: BookingAction): Promise<void> {
        const row = this.sheetRow;
        this.sheetRow = null;
        if (row) await this.act(row, action);
    }

    private async act(row: DayRow, action: BookingAction): Promise<void> {
        if (action === 'reschedule') this.openReschedule(row);
        else if (action === 'history') await this.toggleHistory(row);
        else this.askReason(row, action === 'cancel' ? 'cancelled' : 'no-show');
    }

    trackRow(_: number, r: DayRow): number {
        return r.id;
    }

    canReschedule(r: DayRow): boolean {
        return ['proposed', 'booked', 'confirmed'].includes(r.status);
    }

    canCancel(r: DayRow): boolean {
        return !['fulfilled', 'cancelled', 'no-show'].includes(r.status);
    }

    /** Only the treating roles close a booking against a finished visit. */
    canFulfill(r: DayRow): boolean {
        if (r.status !== 'arrived') return false;
        const role = this.authService?.getUser?.()?.role;
        return role === 'doctor' || role === 'admin';
    }

    async toggleLink(r: DayRow): Promise<void> {
        if (this.linkingId === r.id) {
            this.linkingId = null;
            return;
        }
        this.linkingId = r.id;
        this.linkCandidates[r.id] = [];
        try {
            const visits = await this.dataService.invoke<any[]>('getVisits', r.patient_id) || [];
            const finished = visits.filter((v: any) => String(v.status || '') === 'finished');
            const free: any[] = [];
            for (const v of finished) {
                try {
                    const linked = await this.dataService.invoke<any>('getAppointmentByVisit', v.id);
                    if (!linked) free.push(v);
                } catch {
                    free.push(v);
                }
            }
            this.linkCandidates[r.id] = free;
        } catch (e) {
            console.error('Failed to load linkable visits', e);
        }
    }

    async fulfill(r: DayRow, visit: any): Promise<void> {
        if (this.linkingBusy) return;
        this.linkingBusy = true;
        try {
            await this.dataService.invoke('fulfillAppointment', { id: r.id, visitId: visit.id });
            this.linkingId = null;
            await this.refreshHistory(r.id);
            await this.load();
        } catch (e) {
            await this.dialogService?.open({
                title: 'Link failed',
                message: e instanceof Error ? e.message : 'Could not link the visit.',
                type: 'error'
            });
        } finally {
            this.linkingBusy = false;
        }
    }

    async load(): Promise<void> {
        const seq = ++this.loadSeq;
        const day = this.day;
        this.loading = true;
        if (this.phone()) void this.loadWeek();
        try {
            const rows = await this.dataService.invoke<any[]>('getAppointments', day);
            // Stale LAN responses must not overwrite a newer day selection.
            if (seq !== this.loadSeq || day !== this.day) return;
            this.rows = rows || [];
        } catch (e) {
            console.error('Failed to load appointments', e);
        } finally {
            if (seq === this.loadSeq) this.loading = false;
        }
    }

    async toggleHistory(r: DayRow): Promise<void> {
        if (this.expandedId === r.id) {
            this.expandedId = null;
            return;
        }
        this.expandedId = r.id;
        await this.refreshHistory(r.id);
    }

    /** Reloads one booking's history, clearing it after writes (Greptile #5). */
    private async refreshHistory(id: number): Promise<void> {
        if (this.expandedId !== id) {
            delete this.history[id];
            return;
        }
        try {
            this.history[id] = await this.dataService.invoke<any[]>('getAppointmentHistory', id) || [];
        } catch {
            this.history[id] = [];
        }
    }

    async transition(r: DayRow, to: string, reason?: string): Promise<void> {
        try {
            await this.dataService.invoke('transitionAppointment', { id: r.id, to, reason });
            await this.refreshHistory(r.id);
            await this.load();
        } catch (e) {
            await this.dialogService?.open({
                title: 'Update failed',
                message: e instanceof Error ? e.message : 'Could not update the booking.',
                type: 'error'
            });
        }
    }

    async checkIn(r: DayRow): Promise<void> {
        try {
            const checkedIn = await this.dataService.invoke<any>('checkInAppointment', r.id);
            this.toastService?.success(queuedMessage(this.i18n ?? undefined, r.patient_name ?? '', checkedIn?.tokenNo));
            await this.refreshHistory(r.id);
            await this.load();
        } catch (e) {
            await this.dialogService?.open({
                title: 'Check-in failed',
                message: e instanceof Error ? e.message : 'Could not check in.',
                type: 'error'
            });
        }
    }

    askReason(r: DayRow, target: 'cancelled' | 'no-show'): void {
        this.reasonRow = r;
        this.reasonTarget = target;
        this.reasonTitle = target === 'cancelled' ? 'Cancel booking' : 'Mark no-show';
        this.showReasonDialog = true;
    }

    async onReasonDecided(reason: string | null): Promise<void> {
        this.showReasonDialog = false;
        const row = this.reasonRow;
        this.reasonRow = null;
        if (!reason || !row) return;
        await this.transition(row, this.reasonTarget, reason);
    }

    openCreate(): void {
        this.rescheduling = null;
        this.form = { patientQuery: '', patientId: null, date: this.day, time: '', reason: '' };
        this.patientHits = [];
        this.conflicts = [];
        this.showCreate = true;
    }

    openReschedule(r: DayRow): void {
        this.rescheduling = r;
        this.form = { patientQuery: '', patientId: r.patient_id, date: r.date, time: r.time, reason: r.reason || '' };
        this.conflicts = [];
        this.showCreate = true;
        void this.checkConflicts();
    }

    closeCreate(): void {
        this.showCreate = false;
        this.rescheduling = null;
    }

    async searchPatients(): Promise<void> {
        // A fresh keystroke voids the previous pick: saving must name the
        // patient shown in the field, never a stale selection (Greptile #1).
        this.form.patientId = null;
        const seq = ++this.searchSeq;
        const q = this.form.patientQuery.trim();
        if (q.length < 2) {
            this.patientHits = [];
            return;
        }
        try {
            const hits = await this.dataService.invoke<any[]>('getPatients', q) || [];
            if (seq !== this.searchSeq) return;
            this.patientHits = hits;
        } catch {
            if (seq !== this.searchSeq) return;
            this.patientHits = [];
        }
    }

    pickPatient(p: any): void {
        this.form.patientId = Number(p.id);
        this.form.patientQuery = p.name;
        this.patientHits = [];
    }

    async checkConflicts(): Promise<void> {
        if (!this.form.date || !this.form.time) {
            this.conflicts = [];
            return;
        }
        const seq = ++this.conflictSeq;
        const date = this.form.date;
        const time = this.form.time;
        try {
            const found = await this.dataService.invoke<any[]>('detectConflicts', {
                date,
                time,
                excludeId: this.rescheduling?.id
            }) || [];
            if (seq !== this.conflictSeq || date !== this.form.date || time !== this.form.time) return;
            this.conflicts = found;
        } catch {
            if (seq !== this.conflictSeq) return;
            this.conflicts = [];
        }
    }

    async saveBooking(): Promise<void> {
        // Double clicks must not book twice: one request at a time (Greptile #2).
        if (this.saving) return;
        this.saving = true;
        try {
            if (this.rescheduling) {
                await this.dataService.invoke('saveAppointment', {
                    id: this.rescheduling.id,
                    date: this.form.date,
                    time: this.form.time,
                    reason: this.form.reason
                });
                const moved = this.rescheduling;
                this.closeCreate();
                // Follow a cross-day move to the booking's new day.
                this.day = this.form.date || this.day;
                await this.refreshHistory(moved.id);
                await this.load();
            } else {
                await this.dataService.invoke('saveAppointment', {
                    patient_id: this.form.patientId,
                    date: this.form.date,
                    time: this.form.time,
                    reason: this.form.reason
                });
                this.closeCreate();
                await this.load();
            }
        } catch (e) {
            await this.dialogService?.open({
                title: 'Save failed',
                message: e instanceof Error ? e.message : 'Could not save the booking.',
                type: 'error'
            });
        } finally {
            this.saving = false;
        }
    }
}

/** Clinic-local day as YYYY-MM-DD (Greptile #6: UTC opens the wrong day). */
function localDay(when: Date = new Date()): string {
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}`;
}

/** A YYYY-MM-DD day as a local date, or null. */
function parseDay(day: string | undefined): Date | null {
    const [y, m, d] = String(day ?? '').split('-').map(Number);
    return y && m && d ? new Date(y, m - 1, d) : null;
}
