import { Component, Input, OnChanges, SimpleChanges } from '@angular/core';
import { CommonModule, DatePipe } from '@angular/common';
import type { PatientSummary } from '../../../../main/ai/summaryService';
import type { VisitLine } from '../../../../main/ai/visitSummary';

/**
 * Earlier visits in brief, on the consultation screen. Shown only where the AI
 * add-on is installed. It reads the record and writes nothing to it.
 */
@Component({
  selector: 'app-visit-summary',
  standalone: true,
  imports: [CommonModule, DatePipe],
  template: `
    <div *ngIf="available" class="rounded-lg border border-gray-200 bg-white p-4 shadow-sm" data-testid="visit-summary">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <span class="font-bold text-xs text-gray-700 uppercase tracking-wider">Earlier visits in brief</span>
        <button type="button" *ngIf="!summary" class="btn btn-outline btn-sm max-md:min-h-11" [disabled]="busy" (click)="summarise()" data-testid="visit-summary-run">
          {{ busy ? 'Working on this computer…' : 'Summarise' }}
        </button>
      </div>
      <p *ngIf="error" class="mt-2 text-xs text-red-700" role="alert" data-testid="visit-summary-error">{{ error }}</p>

      <ng-container *ngIf="summary">
        <p *ngIf="!summary.visits.length" class="mt-2 text-xs text-gray-500">No earlier visits.</p>
        <ul class="mt-2 divide-y divide-gray-100">
          <li *ngFor="let visit of summary.visits; trackBy: visitKey" class="py-2 text-sm text-gray-800" data-testid="visit-summary-line">
            <p>
              <span class="font-semibold">{{ visit.date | date:'mediumDate' }}</span>
              <span> · {{ visit.diagnosis || 'No diagnosis recorded' }}</span>
            </p>
            <p *ngIf="visit.medicines.length" class="text-xs text-gray-600">Medicines: {{ visit.medicines.join('; ') }}</p>
            <ng-container *ngIf="visit.summary && !opened.has(visit.visitId); else asRecorded">
              <p class="mt-1">
                <span class="mr-1 rounded border border-purple-300 bg-purple-50 px-1 text-[10px] max-md:text-xs font-bold text-purple-800">AI</span>
                <span data-testid="visit-summary-ai">{{ visit.summary }}</span>
              </p>
            </ng-container>
            <ng-template #asRecorded>
              <p *ngIf="visit.notes" class="mt-1 whitespace-pre-line" data-testid="visit-summary-notes">{{ visit.notes }}</p>
            </ng-template>
            <button type="button" *ngIf="visit.summary" class="text-xs text-blue-700 hover:underline max-md:min-h-11" (click)="toggle(visit)"
                    [attr.aria-expanded]="opened.has(visit.visitId)">
              {{ opened.has(visit.visitId) ? 'Show the short line' : 'Show the full notes' }}
            </button>
          </li>
        </ul>
        <p class="mt-2 text-xs text-gray-500" data-testid="visit-summary-caveat">
          <ng-container *ngIf="summary.totalVisits > summary.visits.length">The latest {{ summary.visits.length }} of {{ summary.totalVisits }} visits. </ng-container>
          Lines marked AI were shortened by a small model on this computer and can leave out something important. Check the full notes before relying on them. Nothing here is advice or is saved to the record.
        </p>
      </ng-container>
    </div>
  `
})
export class VisitSummaryComponent implements OnChanges {
  @Input() patientId: number | null = null;
  /** Earlier visits in the record; with none there is nothing to summarise. */
  @Input() visitCount = 0;
  /** Only clinicians are offered summaries; the main process enforces it too. */
  @Input() role: string | null | undefined = null;

  summary: PatientSummary | null = null;
  installed = false;
  busy = false;
  error = '';
  readonly opened = new Set<number>();
  /** Rises with each patient, so a late answer cannot land on the next one. */
  private generation = 0;

  get available(): boolean {
    return this.installed && this.visitCount > 0 && (this.role === 'doctor' || this.role === 'admin');
  }

  ngOnChanges(changes: SimpleChanges): void {
    // A visit finished or removed makes an earlier summary out of date.
    if (!changes['patientId'] && !changes['visitCount']) return;
    this.generation++;
    this.summary = null;
    this.busy = false;
    this.error = '';
    this.opened.clear();
    void this.refresh();
  }

  async summarise(): Promise<void> {
    const ai = window.electron?.ai;
    if (!ai || !this.patientId) return;
    const generation = this.generation;
    this.busy = true;
    this.error = '';
    try {
      const summary = await ai.summariseVisits(this.patientId);
      if (generation === this.generation) this.summary = summary;
    } catch (e) {
      console.error('Summary failed', e);
      if (generation === this.generation) this.error = 'The summary could not be written. The record is unchanged.';
    } finally {
      if (generation === this.generation) this.busy = false;
    }
  }

  toggle(visit: VisitLine): void {
    if (!this.opened.delete(visit.visitId)) this.opened.add(visit.visitId);
  }

  visitKey(_: number, visit: VisitLine): number {
    return visit.visitId;
  }

  private async refresh(): Promise<void> {
    try {
      this.installed = !!(await window.electron?.ai?.status())?.installed;
    } catch {
      this.installed = false;
    }
  }
}
