import { CommonModule } from '@angular/common';
import { Component, EventEmitter, OnDestroy, OnInit, Output, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { localDateISO } from '../../../shared/local-date';
import { TranslatePipe } from '../i18n/t.pipe';
import { DataService } from '../services/api.service';
import { CloudService } from '../services/cloud.service';
import { isSealedRecords } from '../services/sealed-mode';
import { WhatsappButtonComponent } from '../shared/components/whatsapp-button/whatsapp-button.component';
import { DialogService } from '../shared/services/dialog.service';
import { ToastService } from '../shared/services/toast.service';
import { whatsappNumber } from '../shared/services/whatsapp';
import { bookingErrorText } from './booking-errors';
import { LoadingRowsComponent } from '../shared/components/loading/loading.component';

interface DayRow {
  time: string;
  name: string;
  asked: boolean;
}

/** Requests waiting for an answer, beside that day's appointments. */
@Component({
  selector: 'app-booking-requests',
  standalone: true,
  imports: [CommonModule, FormsModule, TranslatePipe, WhatsappButtonComponent, LoadingRowsComponent],
  template: `
    <div *ngIf="accepted" data-testid="accepted-booking" class="mb-4 flex flex-wrap items-center gap-2 rounded-xl border border-gray-200 bg-white p-3 text-sm text-gray-900">
      <span class="min-w-0 flex-1">{{ 'Booked {name} on {date} at {time}.' | t:{ name: accepted.name, date: accepted.date, time: accepted.time } }}</span>
      <app-whatsapp-button [phone]="accepted.phone" [date]="accepted.date" [time]="accepted.time" [clinic]="clinicName"></app-whatsapp-button>
      <button type="button" (click)="accepted = null" class="btn btn-sm btn-ghost btn-square text-gray-600 max-md:h-11 max-md:w-11" [attr.aria-label]="'Dismiss' | t">✕</button>
    </div>

    <div class="flex flex-wrap items-start gap-5">
      <section class="min-w-0 flex-[999_1_28rem] overflow-hidden rounded-xl border border-gray-200 bg-white" aria-labelledby="waiting-heading">
        <div class="flex items-center justify-between gap-2 border-b border-gray-200 px-4 py-2 md:px-5">
          <h2 id="waiting-heading" class="font-semibold text-gray-900">{{ 'Waiting for you' | t }}</h2>
          <button type="button" (click)="loadRequests()" class="btn btn-sm btn-ghost btn-circle max-md:h-11 max-md:w-11" [attr.aria-label]="'Refresh' | t" [attr.title]="'Refresh' | t">
            <svg aria-hidden="true" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" class="h-5 w-5 stroke-current" [class.animate-spin]="isRefreshing"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" /></svg>
          </button>
        </div>

        <p *ngIf="loaded && requests.length === 0" class="px-5 py-10 text-center text-gray-600">{{ 'No requests waiting.' | t }}</p>
        <app-loading-rows *ngIf="!loaded" class="px-5 py-10"></app-loading-rows>

        <ul>
          <li *ngFor="let req of requests; trackBy: trackById" data-testid="booking-request"
              class="flex flex-wrap gap-x-5 gap-y-2 border-b border-gray-100 p-4 last:border-b-0 md:px-5">
            <button type="button" class="min-h-[44px] w-28 shrink-0 text-left" (click)="show(req)" [attr.aria-label]="'Show that day' | t" [disabled]="!req.date">
              <ng-container *ngIf="req.date; else asked">
                <span class="block text-xl font-bold leading-tight text-gray-900">{{ req.time }}</span>
                <span class="block text-sm text-gray-600">{{ dayLabel(req.date) }}</span>
              </ng-container>
              <ng-template #asked><span class="block font-semibold leading-snug text-amber-800">{{ 'Asked for a call' | t }}</span></ng-template>
            </button>

            <div class="flex min-w-[14rem] flex-1 flex-col gap-3">
              <div class="leading-normal">
                <h3 class="text-base font-semibold text-gray-900">{{ req.patient_name }}</h3>
                <p *ngIf="movedFrom(req) as from" class="font-semibold text-amber-800">{{ 'New time for the visit on {date}' | t:{ date: from } }}</p>
                <p *ngIf="req.reason" class="text-gray-700">{{ req.reason }}</p>
                <p class="text-gray-600">{{ req.phone }}</p>
              </div>

              <div *ngIf="editing === req.id; else actions" class="flex flex-wrap items-end gap-2">
                <label class="flex flex-col gap-1 text-sm text-gray-700">{{ 'Date' | t }}
                  <input type="date" [(ngModel)]="slotFor(req.id).date" [min]="today" class="input input-bordered input-sm h-11" aria-label="Appointment date" />
                </label>
                <label class="flex flex-col gap-1 text-sm text-gray-700">{{ 'Time' | t }}
                  <input type="time" [(ngModel)]="slotFor(req.id).time" class="input input-bordered input-sm h-11 w-32" aria-label="Appointment time" />
                </label>
                <button type="button" class="btn btn-primary btn-sm h-11" [disabled]="busy === req.id || !slotFor(req.id).date || !slotFor(req.id).time" (click)="accept(req)">{{ 'Confirm this time' | t }}</button>
                <button type="button" class="btn btn-ghost btn-sm h-11" (click)="editing = null">{{ 'Back' | t }}</button>
              </div>

              <ng-template #actions>
                <div class="flex flex-wrap gap-2">
                  <ng-container *ngIf="req.date">
                    <button type="button" class="btn btn-primary btn-sm h-11" [disabled]="busy === req.id" (click)="accept(req)">{{ 'Confirm' | t }}</button>
                    <button type="button" class="btn btn-outline btn-sm h-11" (click)="editing = req.id">{{ 'Another time' | t }}</button>
                  </ng-container>
                  <ng-container *ngIf="!req.date">
                    <button type="button" class="btn btn-primary btn-sm h-11" (click)="editing = req.id">{{ 'Set a time' | t }}</button>
                    <a class="btn btn-outline btn-sm h-11" [href]="'tel:' + req.phone">{{ 'Call' | t }}</a>
                  </ng-container>
                  <button type="button" class="btn btn-ghost btn-sm h-11 text-red-700" [disabled]="busy === req.id" (click)="reject(req)">{{ 'Decline' | t }}</button>
                </div>
              </ng-template>
            </div>
          </li>
        </ul>

        <div *ngIf="cancelled.length" data-testid="cancelled-bookings" class="border-t border-gray-200 px-4 py-3 md:px-5">
          <h3 class="mb-1 font-semibold text-gray-900">{{ 'Cancelled by patients' | t }}</h3>
          <ul>
            <li *ngFor="let req of cancelled; trackBy: trackById" class="flex flex-wrap items-center justify-between gap-x-4 py-1 text-gray-700">
              <span>{{ req.patient_name }}</span>
              <span class="text-gray-600">{{ dayLabel(req.date) }}, {{ req.time }}</span>
            </li>
          </ul>
        </div>
      </section>

      <section *ngIf="dayDate" class="min-w-0 flex-[1_1_18rem] rounded-xl border border-gray-200 bg-white p-4" aria-labelledby="day-heading" data-testid="booking-day">
        <h2 id="day-heading" class="mb-3 font-semibold text-gray-900">{{ dayLabel(dayDate) }}</h2>
        <p *ngIf="day.length === 0" class="text-gray-600">{{ 'No appointments yet.' | t }}</p>
        <ul class="flex flex-col gap-2">
          <li *ngFor="let row of day" class="flex items-center gap-3">
            <span class="w-14 shrink-0 tabular-nums text-gray-600">{{ row.time }}</span>
            <span class="flex min-h-[44px] min-w-0 flex-1 items-center justify-between gap-2 rounded-lg border px-3"
                  [ngClass]="row.asked ? 'border-dashed border-primary bg-primary/5 font-semibold' : 'border-gray-200'">
              <span class="min-w-0 truncate" [title]="row.name">{{ row.name }}</span>
              <span *ngIf="row.asked" class="text-sm text-primary">{{ 'New' | t }}</span>
            </span>
          </li>
        </ul>
      </section>
    </div>
  `
})
export class BookingRequestsComponent implements OnInit, OnDestroy {
  readonly sealed = isSealedRecords();
  readonly today = localDateISO(new Date());
  /** How many requests wait, for the tab's count. */
  @Output() waiting = new EventEmitter<number>();

  requests: any[] = [];
  loaded = false;
  /** Visits still to come that patients have called off. */
  cancelled: any[] = [];
  private all: any[] = [];
  clinicName = '';
  /** The last request accepted here, offered for a WhatsApp confirmation. */
  accepted: { name: string; phone: string; date: string; time: string } | null = null;
  /** The request whose date and time are being set. */
  editing: unknown = null;
  busy: unknown = null;
  dayDate = '';
  day: DayRow[] = [];
  private shown: unknown = null;

  private refreshInterval: any;
  private stopRequestsListener: () => void = () => undefined;
  // Date and time staff pick, kept across list refreshes.
  private slots = new Map<string, { date: string; time: string }>();

  readonly cloud = inject(CloudService);
  private readonly dialogService = inject(DialogService);
  private readonly toastService = inject(ToastService);
  private readonly dataService = inject(DataService);

  async ngOnInit() {
    void this.loadClinicName();
    // New or decided requests show at once (#216): main's push in the app,
    // the server's events stream for clients. The requests are saved
    // already, so this reloads the list without asking the cloud again.
    this.stopRequestsListener = this.cloud.onRequestsChanged(() => this.reloadSaved());
    // With sealed records the clinic computer fetches the mail and its saves arrive
    // by themselves, so it is asked only when someone presses Refresh.
    const poll = () => this.loadRequests(this.sealed ? { sync: false } : {});
    await poll();
    // Poll every 30s locally for UI updates
    this.refreshInterval = setInterval(poll, 30000);
  }

  ngOnDestroy() {
    if (this.refreshInterval) clearInterval(this.refreshInterval);
    this.stopRequestsListener();
  }

  private async loadClinicName() {
    try {
      const settings = await this.dataService.invoke<any>('getPublicSettings');
      this.clinicName = settings?.clinic_name || '';
    } catch {
      // The message then leaves the clinic's name out.
    }
  }

  isRefreshing = false;
  // A change announced mid-refresh reloads once the refresh ends, and a
  // Refresh pressed meanwhile still fetches the mail.
  private reloadPending = false;
  private syncPending = false;

  async loadRequests(options: { sync?: boolean } = {}) {
    if (this.isRefreshing) {
      if (options.sync === false) this.reloadPending = true;
      else this.syncPending = true;
      return;
    }

    this.isRefreshing = true;
    try {
      // Fetch from the cloud first; requests already saved here still show when that fails.
      if (options.sync !== false) await this.syncFromCloud();
      const allRequests = await this.cloud.getAppointmentRequests();
      this.all = allRequests || [];
      this.requests = this.all.filter((r: any) => r.status === 'pending');
      this.cancelled = this.all.filter((r: any) => r.status === 'cancelled' && r.patient_name && r.date >= this.today);
      this.waiting.emit(this.requests.length);
      const shown = this.requests.find((r) => r.id === this.shown && r.date) ?? this.requests.find((r) => r.date);
      await this.show(shown);
    } catch (e) {
      console.error('Failed to load requests', e);
    } finally {
      this.loaded = true;
      // ensure distinct animation time
      setTimeout(() => {
        this.isRefreshing = false;
        if (this.syncPending) {
          this.syncPending = this.reloadPending = false;
          this.loadRequests().catch(() => undefined);
        } else if (this.reloadPending) {
          this.reloadPending = false;
          this.reloadSaved();
        }
      }, 500);
    }
  }

  /** Reloads the requests saved here; loadRequests catches its own errors. */
  private reloadSaved(): void {
    this.loadRequests({ sync: false }).catch(() => undefined);
  }

  private async syncFromCloud(): Promise<void> {
    try {
      await this.cloud.syncNow();
    } catch (e: any) {
      console.error('Failed to sync requests', e);
      this.toastService.warning((this.sealed && e?.message) || 'Could not reach NalamDesk Cloud. Showing the requests already on this computer.', 'Not refreshed');
    }
  }

  /** The appointments of the day `req` asks for, with its time among them. */
  async show(req: any): Promise<void> {
    this.shown = req?.id ?? null;
    this.dayDate = req?.date ?? '';
    if (!this.dayDate) {
      this.day = [];
      return;
    }
    let appointments: any[] = [];
    try {
      appointments = (await this.cloud.getAppointments(this.dayDate)) as any[] || [];
    } catch (e) {
      console.error('Failed to load that day', e);
    }
    this.day = [
      ...appointments.filter((a) => a.status !== 'cancelled').map((a) => ({ time: String(a.time || '').slice(0, 5), name: a.patient_name || '', asked: false })),
      { time: req.time, name: req.patient_name, asked: true }
    ].sort((a, b) => a.time.localeCompare(b.time));
  }

  dayLabel(date: string): string {
    const [y, m, d] = date.split('-').map(Number);
    if (!y || !m || !d) return date;
    return new Date(y, m - 1, d).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
  }

  /** When `req` is a change of time: the day and time it was before. */
  movedFrom(req: any): string {
    const old = req.replaces ? this.all.find((r) => r.id === req.replaces && r.phone === req.phone) : undefined;
    return old?.date ? `${this.dayLabel(old.date)}, ${old.time}` : '';
  }

  trackById(index: number, item: any) {
    return item.id;
  }

  /** The date and time being set for a request; starts from the one asked for. */
  slotFor(id: unknown): { date: string; time: string } {
    const key = String(id);
    let slot = this.slots.get(key);
    if (!slot) {
      const req = this.requests.find((r) => String(r.id) === key);
      slot = { date: req?.date || '', time: req?.time || '' };
      this.slots.set(key, slot);
    }
    return slot;
  }

  async accept(req: any) {
    // The time asked for, unless staff are setting another; a call request has none.
    const { date, time } = this.editing === req.id || !req.date ? this.slotFor(req.id) : { date: req.date, time: req.time };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '') || !/^\d{2}:\d{2}$/.test(time || '')) {
      this.editing = req.id;
      return;
    }
    if (this.busy != null) return;
    this.busy = req.id;
    // The cloud books the slot and updates the patient's status page first
    // (a lapsed or taken slot stops here); main then books the appointment
    // and marks the request accepted in one step, so a crash cannot leave
    // an accepted request without its appointment.
    try {
      await this.cloud.decide(req.id, 'accepted', { date, time });
    } catch (e) {
      await this.showError('Confirm failed', e);
      await this.loadRequests();
      return;
    } finally {
      this.busy = null;
    }
    this.editing = null;
    this.slots.delete(String(req.id));
    this.accepted = !this.sealed && whatsappNumber(req.phone) ? { name: req.patient_name, phone: req.phone, date, time } : null;
    await this.loadRequests();
    this.toastService.success(`Appointment created for ${req.patient_name}.`, 'Booking confirmed');
  }

  async reject(req: any) {
    const confirmed = await this.dialogService.open({
      title: 'Decline booking?',
      message: req.date
        ? `${req.patient_name}'s request for ${req.date} at ${req.time} will be declined.`
        : `${req.patient_name}'s call request will be declined.`,
      type: 'confirm',
      confirmText: 'Decline',
      cancelText: 'Keep'
    });
    if (!confirmed) return;
    try {
      await this.cloud.decide(req.id, 'declined');
    } catch (e) {
      await this.showError('Decline failed', e);
    }
    this.loadRequests();
  }

  private async showError(title: string, e: unknown) {
    await this.dialogService.open({ title, message: bookingErrorText(e), type: 'error' });
  }
}
