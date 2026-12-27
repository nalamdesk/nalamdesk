import { Component, EventEmitter, Input, Output } from '@angular/core';
import { CommonModule } from '@angular/common';

import { TranslatePipe } from '../i18n/t.pipe';
import { URGENCY, urgencyOf } from '../shared/urgency';
import { minutesSince } from '../shared/wait-time';

/** The phone layout's "next patient": token, name, how long they have waited, and one button. */
@Component({
  selector: 'app-next-patient-card',
  standalone: true,
  imports: [CommonModule, TranslatePipe],
  host: { class: 'block' },
  template: `
    <div class="border-y border-gray-200 bg-white p-4" data-testid="phone-next-patient">
      <button type="button" class="flex w-full gap-4 text-left" (click)="details.emit()">
        <span class="min-w-[52px] font-display text-5xl font-bold leading-none tracking-tight text-gray-900">{{ item.token_no ?? '-' }}</span>
        <span class="min-w-0 flex-1">
          <span class="flex items-baseline justify-between gap-2">
            <span class="min-w-0 break-words font-display text-xl font-bold leading-snug text-gray-900">{{ item.patient_name }}</span>
            <span class="flex-none text-sm font-semibold" [ngClass]="style.text">{{ style.label | t }}</span>
          </span>
          <span class="mt-0.5 block text-[15px] leading-snug text-gray-600">
            {{ '{age} years' | t:{ age: item.age } }}, <span class="lowercase">{{ item.gender | t }}</span>.
            <ng-container *ngIf="minutes !== null">{{ 'Waiting {n} min' | t:{ n: minutes } }}</ng-container>
          </span>
          <span *ngIf="item.has_abnormal_vitals" class="mt-1 block text-sm font-semibold text-red-700">{{ 'Abnormal Vitals' | t }}</span>
          <span *ngIf="item.triage_notes" class="mt-1.5 block break-words text-[15px] leading-snug text-gray-900">{{ item.triage_notes }}</span>
        </span>
      </button>
      <button *ngIf="action" type="button" (click)="primary.emit()" data-testid="phone-next-action"
              class="btn btn-primary mt-4 min-h-12 w-full text-base">
        {{ (action === 'vitals' ? 'Record vitals' : item.active_encounter_id ? 'Resume Consult' : 'Start Consult') | t }}
      </button>
    </div>
  `
})
export class NextPatientCardComponent {
  @Input({ required: true }) item: any;
  @Input() action: 'consult' | 'vitals' | null = null;
  @Output() primary = new EventEmitter<void>();
  @Output() details = new EventEmitter<void>();

  get style() {
    return URGENCY[urgencyOf(this.item?.urgency)];
  }

  get minutes(): number | null {
    return minutesSince(this.item?.check_in_time);
  }
}
