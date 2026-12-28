import { CommonModule } from '@angular/common';
import { Component, OnInit, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { hasHours, indiaNow, VISIT_MINUTES, HOURS_PER_DAY, type BookingProfile, type HourRange } from '../../../shared/booking-profile';
import { TranslatePipe } from '../i18n/t.pipe';
import { CloudService } from '../services/cloud.service';
import { DialogService } from '../shared/services/dialog.service';
import { ToastService } from '../shared/services/toast.service';
import { bookingErrorText } from './booking-errors';

const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const FIRST_HOURS: HourRange = ['09:00', '13:00'];

/** Weekly hours: the open times patients see are worked out from them. */
@Component({
  selector: 'app-booking-hours',
  standalone: true,
  imports: [CommonModule, FormsModule, TranslatePipe],
  template: `
    <p *ngIf="failed" role="alert" class="rounded-xl bg-red-50 p-4 text-red-800">{{ failed }}
      <button type="button" class="btn btn-sm btn-ghost" (click)="load()">{{ 'Retry' | t }}</button></p>

    <form *ngIf="profile" (ngSubmit)="save()" class="flex flex-col gap-4">
      <div class="flex flex-wrap items-start gap-5">
        <ul class="min-w-0 flex-[999_1_28rem] rounded-xl border border-gray-200 bg-white">
          <li *ngFor="let name of days; index as day" class="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-gray-100 px-3 py-2 last:border-b-0 sm:px-4">
            <label class="flex min-h-[44px] w-36 cursor-pointer items-center gap-3 font-semibold text-gray-900">
              <input type="checkbox" class="toggle toggle-primary toggle-sm" [checked]="profile.hours[day].length > 0"
                     (change)="toggleDay(day)" [disabled]="readOnly" />
              {{ name | t }}
            </label>
            <!-- On a phone the hours take a line of their own, under the day. -->
            <div class="flex min-w-0 flex-col gap-2 sm:flex-1" [ngClass]="profile.hours[day].length > 0 ? 'max-sm:order-last max-sm:w-full' : 'max-sm:flex-1'">
              <span *ngIf="profile.hours[day].length === 0" class="text-gray-600">{{ 'Closed' | t }}</span>
              <ng-container *ngFor="let range of profile.hours[day]; index as i; trackBy: byIndex">
                <div class="flex items-center gap-1.5">
                  <input type="time" [name]="'from' + day + '-' + i" [(ngModel)]="range[0]" class="input input-bordered input-sm h-11 min-w-0 flex-1 px-2 sm:max-w-[8.5rem] max-sm:[&::-webkit-calendar-picker-indicator]:hidden" [disabled]="readOnly" [attr.aria-label]="'{day} from' | t:{ day: (name | t) }" />
                  <span aria-hidden="true">–</span>
                  <input type="time" [name]="'to' + day + '-' + i" [(ngModel)]="range[1]" class="input input-bordered input-sm h-11 min-w-0 flex-1 px-2 sm:max-w-[8.5rem] max-sm:[&::-webkit-calendar-picker-indicator]:hidden" [disabled]="readOnly" [attr.aria-label]="'{day} to' | t:{ day: (name | t) }" />
                  <button type="button" class="btn btn-ghost btn-sm btn-square h-11 w-11 shrink-0" (click)="removeRange(day, i)" [disabled]="readOnly" [attr.aria-label]="('Remove' | t) + ' ' + (name | t)">✕</button>
                </div>
                <span *ngIf="range[0] >= range[1]" class="text-sm text-red-700">{{ 'Ends before it starts.' | t }}</span>
              </ng-container>
            </div>
            <button *ngIf="profile.hours[day].length > 0 && profile.hours[day].length < maxRanges" type="button" class="btn btn-ghost btn-sm ml-auto h-11 text-primary" (click)="addRange(day)" [disabled]="readOnly" [attr.aria-label]="('Add hours' | t) + ' ' + (name | t)">+ {{ 'Add hours' | t }}</button>
          </li>
        </ul>

        <div class="flex min-w-0 flex-[1_1_18rem] flex-col gap-5 rounded-xl border border-gray-200 bg-white p-4">
          <fieldset>
            <legend class="mb-2 font-semibold text-gray-900">{{ 'Each visit' | t }}</legend>
            <div class="flex gap-2">
              <button *ngFor="let m of visitMinutes" type="button" class="btn btn-sm h-11 flex-1" [class.btn-neutral]="profile.minutes === m" [class.btn-outline]="profile.minutes !== m" [attr.aria-pressed]="profile.minutes === m" (click)="profile.minutes = m" [disabled]="readOnly">{{ m }} {{ 'min' | t }}</button>
            </div>
          </fieldset>
          <fieldset>
            <legend class="mb-2 font-semibold text-gray-900">{{ 'Patients can book ahead' | t }}</legend>
            <div class="flex gap-2">
              <button type="button" class="btn btn-sm h-11 flex-1" [class.btn-neutral]="profile.weeks === 1" [class.btn-outline]="profile.weeks !== 1" [attr.aria-pressed]="profile.weeks === 1" (click)="profile.weeks = 1" [disabled]="readOnly">{{ '1 week' | t }}</button>
              <button type="button" class="btn btn-sm h-11 flex-1" [class.btn-neutral]="profile.weeks === 2" [class.btn-outline]="profile.weeks !== 2" [attr.aria-pressed]="profile.weeks === 2" (click)="profile.weeks = 2" [disabled]="readOnly">{{ '2 weeks' | t }}</button>
            </div>
          </fieldset>
          <div>
            <h2 class="mb-2 font-semibold text-gray-900">{{ 'Days off' | t }}</h2>
            <ul>
              <li *ngFor="let date of profile.daysOff" class="flex min-h-[44px] items-center justify-between border-t border-gray-100">
                <span>{{ dayLabel(date) }}</span>
                <button type="button" class="btn btn-ghost btn-sm btn-square h-11 w-11" (click)="removeDayOff(date)" [disabled]="readOnly" [attr.aria-label]="('Remove' | t) + ' ' + dayLabel(date)">✕</button>
              </li>
            </ul>
            <div class="mt-2 flex gap-2">
              <input type="date" name="dayOff" [(ngModel)]="newDayOff" [min]="today" class="input input-bordered input-sm h-11 min-w-0 flex-1" [disabled]="readOnly" [attr.aria-label]="'Day off' | t" />
              <button type="button" class="btn btn-outline btn-sm h-11" (click)="addDayOff()" [disabled]="readOnly || !newDayOff">{{ 'Add a day off' | t }}</button>
            </div>
          </div>
        </div>
      </div>

      <div class="flex flex-wrap items-center gap-3">
        <button type="submit" class="btn btn-primary" [disabled]="readOnly || saving">{{ (saving ? 'Saving…' : 'Save hours') | t }}</button>
        <span class="text-gray-600">{{ 'Existing appointments don’t change.' | t }}</span>
      </div>
    </form>
  `
})
export class BookingHoursComponent implements OnInit {
  readonly days = DAYS;
  readonly visitMinutes = VISIT_MINUTES;
  readonly maxRanges = HOURS_PER_DAY;
  readonly today = indiaNow(Date.now()).date;
  profile: BookingProfile | null = null;
  newDayOff = '';
  saving = false;
  failed = '';
  /** Only an admin changes what patients see. */
  readOnly = false;

  private readonly cloud = inject(CloudService);
  private readonly dialog = inject(DialogService);
  private readonly toast = inject(ToastService);

  ngOnInit() {
    void this.load();
  }

  async load(): Promise<void> {
    this.failed = '';
    try {
      const { profile } = await this.cloud.getBookingProfile();
      this.profile = { ...profile, daysOff: profile.daysOff.filter((d) => d >= this.today) };
    } catch (e) {
      this.failed = bookingErrorText(e);
    }
  }

  byIndex(index: number) {
    return index;
  }

  /** A day turned on starts with the hours of the open day before it. */
  toggleDay(day: number): void {
    const hours = this.profile!.hours;
    if (hours[day].length > 0) {
      hours[day] = [];
      return;
    }
    const like = [...hours.slice(0, day)].reverse().find((ranges) => ranges.length > 0) ?? [FIRST_HOURS];
    hours[day] = like.map(([from, to]): HourRange => [from, to]);
  }

  addRange(day: number): void {
    this.profile!.hours[day].push(['17:00', '20:00']);
  }

  removeRange(day: number, index: number): void {
    this.profile!.hours[day].splice(index, 1);
  }

  addDayOff(): void {
    if (!this.newDayOff || this.profile!.daysOff.includes(this.newDayOff)) return;
    this.profile!.daysOff = [...this.profile!.daysOff, this.newDayOff].sort();
    this.newDayOff = '';
  }

  removeDayOff(date: string): void {
    this.profile!.daysOff = this.profile!.daysOff.filter((d) => d !== date);
  }

  dayLabel(date: string): string {
    const [y, m, d] = date.split('-').map(Number);
    return new Date(y, m - 1, d).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
  }

  async save(): Promise<void> {
    if (!this.profile || this.saving) return;
    if (this.profile.hours.some((day) => day.some(([from, to]) => !from || !to || from >= to))) {
      await this.dialog.open({ title: 'Check the hours', message: 'Each set of hours needs a start and a later end.', type: 'error' });
      return;
    }
    this.saving = true;
    try {
      const { profile, listed } = await this.cloud.saveBookingProfile(this.profile);
      this.profile = profile;
      this.toast.success(
        listed ? (hasHours(profile) ? 'Patients see the new times now.' : 'No times are open now.') : 'Patients see these once you turn on Taking requests.',
        'Hours saved');
    } catch (e) {
      await this.dialog.open({ title: 'Hours not saved', message: bookingErrorText(e), type: 'error' });
    } finally {
      this.saving = false;
    }
  }
}
