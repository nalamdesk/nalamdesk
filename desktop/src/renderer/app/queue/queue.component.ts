
import { Component, HostListener, NgZone, OnInit, OnDestroy, inject, signal } from '@angular/core';
import { CommonModule, DatePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { DataService } from '../services/api.service';
import { AuthService } from '../services/auth.service';
import { VitalsFormComponent } from '../visits/vitals/vitals-form.component';
import { newRequestId } from '../services/request-id';
import { DialogService } from '../shared/services/dialog.service';
import { ReasonDialogComponent } from '../shared/components/reason-dialog/reason-dialog.component';
import { SharedTableComponent } from '../shared/components/table/table.component';
import { ViewToggleComponent, CompactView, restoreCompactView, persistCompactView } from '../shared/components/view-toggle/view-toggle.component';
import { QueueCountService } from '../shared/services/queue-count.service';
import { ServerConnectionService } from '../services/server-connection.service';
import type { Subscription } from 'rxjs';
import { ColDef } from 'ag-grid-community';
import { DoctorPickService, SOLE_PRACTITIONER_REASON } from '../shared/services/doctor-pick.service';
import { URGENCY, URGENCY_LEVELS, urgencyOf } from '../shared/urgency';
import { TranslatePipe } from '../i18n/t.pipe';
import { I18nService } from '../i18n/i18n.service';
import { DialogDirective } from '../shared/directives/dialog.directive';

@Component({
  selector: 'app-queue',
  standalone: true,
  imports: [CommonModule, DatePipe, FormsModule, VitalsFormComponent, SharedTableComponent, ViewToggleComponent, ReasonDialogComponent, TranslatePipe, DialogDirective],
  template: `
    <div class="h-full bg-gray-100 p-4 md:p-8 font-sans flex flex-col overflow-y-auto">
      <div class="w-full">
        <!-- Header: Queue is top-level nav (sidebar + breadcrumb), so no back
             button. Subline is operational counts, not marketing copy. -->
        <div class="flex flex-wrap items-end justify-between gap-2 mb-4">
          <div class="w-full md:w-auto">
            <h1 class="text-2xl font-bold text-gray-800">{{ 'Patient Queue' | t }}</h1>
            <p class="text-sm text-gray-600">{{ '{waiting} waiting · {consult} in consultation' | t:{ waiting: waitingCount(), consult: inConsultCount() } }}</p>
          </div>
          <div class="flex flex-wrap items-center justify-between gap-2 w-full md:w-auto">
            <button type="button" (click)="openDisplay()" class="btn btn-sm btn-outline whitespace-nowrap order-last md:order-none"
                    title="Show token numbers on a waiting-room screen">{{ 'Waiting-room display' | t }}</button>
            <div class="relative w-full md:w-auto">
              <input type="text" [(ngModel)]="searchTerm" [placeholder]="'Search name, mobile, urgency…' | t"
                     aria-label="Search queue"
                     class="w-full md:w-64 pl-9 pr-3 py-1.5 text-sm border border-gray-300 rounded-md shadow-sm focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500">
              <span class="absolute left-2.5 top-2 max-md:top-3.5 text-gray-400">
                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" class="w-4 h-4"><path stroke-linecap="round" stroke-linejoin="round" d="m21 21-5.197-5.197m0 0A7.5 7.5 0 1 0 5.196 5.196a7.5 7.5 0 0 0 10.607 10.607Z" /></svg>
              </span>
            </div>
            <!-- Narrow-viewport view switch: cards for triage flow, grid for filter/sort -->
            <app-view-toggle class="md:hidden" [value]="mobileView" (valueChange)="setMobileView($event)" label="Queue view"></app-view-toggle>
          </div>
        </div>

        <!-- Standard AG Grid (shared-table, cf. Settings and Patient Chart) -->
        <!-- Scan & Share dock: incoming ABHA tokens awaiting 1-click check-in -->
        <div *ngIf="shareTokens.length > 0" class="mb-4 rounded-lg border border-blue-200 bg-blue-50/60 p-3">
          <div class="flex items-center justify-between mb-2">
            <h3 class="text-sm font-bold text-blue-800">Incoming Scans ({{ shareTokens.length }})</h3>
            <span class="text-xs text-blue-600">Press Space or tap a token to check in</span>
          </div>
          <div class="flex flex-wrap gap-2">
            <button *ngFor="let t of shareTokens" (click)="acceptShareToken(t)"
                    [disabled]="acceptingTokenId != null"
                    class="bg-white border border-blue-200 hover:border-blue-500 hover:bg-blue-50 rounded-lg px-3 py-2 text-sm transition text-left shadow-sm disabled:opacity-50">
              <span class="font-bold text-blue-800">[Token #{{ t.token_no }}]</span>
              <span class="font-medium text-gray-800 ml-1">{{ t.patient_name }}</span>
              <span class="text-gray-500 text-xs ml-1">{{ t.age || '-' }}/{{ t.gender || '-' }}</span>
              <span *ngIf="t.abha_address" class="block font-mono text-xs text-blue-700 mt-0.5">{{ t.abha_address }}</span>
            </button>
          </div>
        </div>
        <div class="h-[calc(100vh-15rem)] min-h-[320px]"
             [ngClass]="mobileView === 'grid' ? 'block' : 'hidden md:block'">
          <app-shared-table [rowData]="visibleQueue()" [columnDefs]="queueColumnDefs" [pagination]="false" [pageSize]="50"
            [emptyTitle]="queue().length ? 'No one matches this search' : 'No one is waiting'"
            [emptyHint]="queue().length ? '' : 'Register a patient or add one from Patients to start the queue.'">
            <div toolbar-left class="flex items-center gap-2">
              <span class="text-xs text-gray-500">{{ visibleQueue().length }} of {{ queue().length }} in queue</span>
            </div>
          </app-shared-table>
        </div>
        <!-- Compact cards for narrow / LAN-phone viewports: same data and
             actions, no horizontal grid scroll. -->
        <div class="max-h-[calc(100vh-16rem)] overflow-y-auto space-y-2 pb-4"
             [ngClass]="mobileView === 'cards' ? 'block md:hidden' : 'hidden'">
          <div *ngIf="visibleQueue().length === 0" class="text-center text-sm text-gray-600 py-8">{{ 'No patients match' | t }}</div>
          <div *ngFor="let item of visibleQueue()" class="bg-white rounded-lg border border-gray-200 p-3 shadow-sm">
            <div class="flex items-center justify-between gap-2">
              <span class="badge badge-sm font-bold uppercase tracking-wider {{ urgencyBadgeClass(getItemUrgency(item)) }}">{{ urgencyLabel(getItemUrgency(item)) | t }}</span>
              <span class="font-mono text-xs text-gray-500">{{ item.check_in_time ? (item.check_in_time | date:'shortTime') : '' }} · {{ getWaitTime(item.check_in_time) }} wait</span>
            </div>
            <div class="mt-1.5 font-bold text-gray-800"><span *ngIf="item.token_no != null" class="font-display text-blue-700 mr-1.5">#{{ item.token_no }}</span>{{ item.patient_name }}</div>
            <div class="text-xs text-gray-500">{{ '{age} years' | t:{ age: item.age } }} • {{ item.gender | t }}</div>
            <div *ngIf="item.has_abnormal_vitals" class="badge badge-error badge-outline gap-1 text-xs mt-1 font-semibold">{{ 'Abnormal Vitals' | t }}</div>
            <div *ngIf="item.triage_notes" class="text-xs text-gray-500 italic mt-1">{{ item.triage_notes }}</div>
            <div class="mt-2.5 flex items-center gap-2">
              <button *ngIf="primaryAction() === 'consult'" (click)="startConsult(item)" class="btn btn-primary btn-sm flex-1">{{ (item.active_encounter_id ? 'Resume Consult' : 'Start Consult') | t }}</button>
              <button *ngIf="primaryAction() === 'vitals'" (click)="openVitals(item)" class="btn btn-primary btn-sm flex-1">{{ 'Record vitals' | t }}</button>
              <button (click)="openRowMenu(item, $event)" class="btn btn-ghost btn-sm btn-square border border-gray-200 ml-auto" [attr.aria-label]="'More actions for ' + item.patient_name">
                <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="12" cy="19" r="1.8"/></svg>
              </button>
            </div>
          </div>
        </div>
      </div>

      <!-- Row overflow menu: fixed overlay so grid row bounds never clip it -->
      <div *ngIf="rowMenu" class="fixed inset-0 z-40" (click)="closeRowMenu()"></div>
      <div *ngIf="rowMenu" role="menu" aria-label="Queue row actions"
           class="fixed z-50 w-56 bg-white rounded-lg border border-gray-200 py-1"
           [ngStyle]="{ left: rowMenu.x + 'px', top: rowMenu.y + 'px' }">
        <button role="menuitem" (click)="menuAction('triage')" class="w-full text-left px-4 py-2.5 text-sm text-gray-700 hover:bg-gray-50">{{ 'Triage reassessment' | t }}</button>
        <button *ngIf="primaryAction() !== 'vitals'" role="menuitem" (click)="menuAction('vitals')" class="w-full text-left px-4 py-2.5 text-sm text-gray-700 hover:bg-gray-50">{{ 'Record vitals' | t }}</button>
        <button *ngIf="rowMenu.item.status !== 'in-consult' && canRemoveFromQueue()" role="menuitem" (click)="menuAction('remove')" class="w-full text-left px-4 py-2.5 text-sm text-red-600 hover:bg-red-50">{{ 'Remove from queue' | t }}</button>
      </div>
      
      <!-- Reassess Triage Modal -->
      <div *ngIf="showTriageModal" appDialog #dlg="appDialog" (appDialogClose)="closeTriageModal()" class="modal modal-open">
        <div class="modal-box max-w-lg">
          <h3 class="font-bold text-lg flex items-center gap-2 text-gray-800">
            <svg xmlns="http://www.w3.org/2000/svg" class="w-5 h-5 text-warning" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 10V3L4 14h7v7l9-11h-7z" /></svg>
            Triage Reassessment: {{ selectedQueueItem?.patient_name }}
          </h3>
          <p class="text-sm text-gray-500 mt-1">Current Urgency: <span class="font-bold uppercase text-gray-700">{{ urgencyLabel(selectedQueueItem?.urgency) | t }}</span></p>

          <div class="form-control mt-4">
            <span class="label"><span id="triage-tier" class="label-text font-semibold">Select New Urgency Tier</span></span>
            <div class="grid grid-cols-2 gap-2" role="group" aria-labelledby="triage-tier">
              <button type="button" *ngFor="let level of urgencyLevels" (click)="selectedUrgency = level"
                      [attr.data-testid]="'triage-' + level" [attr.aria-pressed]="selectedUrgency === level"
                      class="min-h-11 md:min-h-8 rounded-md border px-3 text-sm font-semibold"
                      [ngClass]="selectedUrgency === level ? urgency[level].badge + ' ring-2 ring-offset-2 ring-gray-800' : urgency[level].choice">
                {{ urgency[level].label | t }}
              </button>
            </div>
          </div>

          <div class="form-control mt-4">
            <label class="label" for="triage-reason"><span class="label-text font-semibold">Clinical Reason for Reassessment *</span></label>
            <textarea id="triage-reason" required [(ngModel)]="triageReason" 
                      rows="2" 
                      placeholder="Enter clinical reason (e.g., patient condition worsening, chest pain onset...)" 
                      class="textarea textarea-bordered w-full"></textarea>
          </div>

          <!-- Triage History -->
          <div *ngIf="triageHistory.length > 0" class="mt-4 border-t pt-3">
            <h4 class="text-xs font-bold uppercase text-gray-500 mb-2">Triage Audit Trail</h4>
            <div class="max-h-32 overflow-y-auto space-y-2 text-xs">
              <div *ngFor="let h of triageHistory" class="p-2 bg-gray-100 rounded flex justify-between items-start">
                <div>
                  <span class="font-bold uppercase" [ngClass]="urgencyTextClass(h.new_urgency || h.urgency_label)">{{ h.new_urgency || h.urgency_label }}</span>
                  <span class="text-gray-600 ml-1">- {{ h.reason }}</span>
                </div>
                <div class="text-gray-500 text-right shrink-0 ml-2">
                  <div>{{ h.assessor_name || 'Staff' }}</div>
                  <div>{{ h.created_at | date:'shortTime' }}</div>
                </div>
              </div>
            </div>
          </div>

          <div class="modal-action">
            <button type="button" class="btn btn-ghost" (click)="closeTriageModal()">Cancel</button>
            <button type="button" class="btn btn-primary" [disabled]="!triageReason.trim() || savingTriage" (click)="submitTriageReassessment()">
              {{ savingTriage ? 'Saving...' : 'Update Urgency' }}
            </button>
          </div>
        </div>
      </div>

      <!-- Vitals Modal -->
      <app-vitals-form *ngIf="showVitalsModal" 
        (closeDialog)="closeVitalsModal()" 
        (vitalsSaved)="onVitalsSaved($event)"
        [patientId]="selectedPatientIdForVitals"
        [queueEntryId]="selectedQueueEntryIdForVitals"
        [visitId]="selectedVisitIdForVitals">
      </app-vitals-form>

      <app-reason-dialog
        [open]="showRemoveDialog"
        [required]="false"
        title="Remove from queue"
        message="The patient leaves the live queue. Triage history is preserved in the audit trail."
        placeholder="Reason for removal (optional)"
        confirmText="Remove"
        (decided)="onRemoveDecided($event)">
      </app-reason-dialog>
    </div>
  `
})
export class QueueComponent implements OnInit, OnDestroy {
  queue = signal<any[]>([]);
  refreshIntervalId: any;
  private readonly startRequestIds = new Map<number, string>();

  // Client-side search across identity + triage fields. One code path feeds
  // both the grid and the compact cards, so narrow viewports filter the same.
  searchTerm = '';
  // Narrow-viewport layout override; desktop always uses the grid.
  mobileView: CompactView = 'cards';
  private static readonly MOBILE_VIEW_KEY = 'nalamdesk.queue.mobileView';

  visibleQueue(): any[] {
    const term = this.searchTerm.trim().toLowerCase();
    if (!term) return this.queue();
    return this.queue().filter((q: any) => [q?.patient_name, q?.mobile, q?.urgency, q?.status, q?.triage_notes]
      .some((v: unknown) => String(v ?? '').toLowerCase().includes(term)));
  }

  setMobileView(view: CompactView): void {
    this.mobileView = view;
    persistCompactView(QueueComponent.MOBILE_VIEW_KEY, view);
  }

  private restoreMobileView(): void {
    this.mobileView = restoreCompactView(QueueComponent.MOBILE_VIEW_KEY);
  }

  // Resolved lazily: column definitions call tr() while fields are still
  // initialising, and unit tests construct the component outside Angular.
  private i18nRef?: I18nService;
  private tr(text: string, params?: Record<string, unknown>): string {
    if (!this.i18nRef) {
      try { this.i18nRef = inject(I18nService, { optional: true }) ?? undefined; } catch { /* outside Angular */ }
      this.i18nRef ??= new I18nService();
    }
    return this.i18nRef.t(text, params);
  }

  private escHtml(value: unknown): string {
    const map: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
    return String(value ?? '').replace(/[&<>"']/g, (c) => map[c]);
  }

  // Standard AG Grid columns (shared-table). Same clinical chrome as the
  // previous hand table: urgency badges, patient identity with vitals alerts,
  // check-in times, status, and one primary action plus an overflow menu.
  // Secondary actions live in the fixed row menu so rows stay scannable and
  // narrow viewports get the card layout instead of grid scroll.
  queueColumnDefs: ColDef[] = [
    {
      headerName: this.tr('Token'), width: 96, minWidth: 84, maxWidth: 110,
      valueGetter: (params: any) => params.data?.token_no ?? null,
      comparator: (a: any, b: any) => (a ?? Number.MAX_SAFE_INTEGER) - (b ?? Number.MAX_SAFE_INTEGER),
      cellRenderer: (params: any) => params.value == null
        ? '<span class="text-gray-500">-</span>'
        : `<span class="font-display font-bold text-lg text-blue-700" data-testid="queue-token">#${this.escHtml(params.value)}</span>`
    },
    {
      headerName: this.tr('Urgency / Triage'), flex: 1.2, minWidth: 150,
      valueGetter: (params: any) => this.getItemUrgency(params.data),
      // Clinical severity order, not lexical: immediate > urgent > priority > routine.
      comparator: (a: any, b: any) => this.urgencyRank(a) - this.urgencyRank(b),
      cellRenderer: (params: any) => {
        const level = String(params.value || 'routine');
        const badge = this.urgencyBadgeClass(level);
        const notes = params.data?.triage_notes
          ? `<div class="text-xs text-gray-500 italic" title="${this.escHtml(params.data.triage_notes)}">${this.escHtml(params.data.triage_notes)}</div>`
          : '';
        return `<span class="badge badge-sm font-bold uppercase tracking-wider ${badge}">${this.escHtml(this.tr(this.urgencyLabel(level)))}</span>${notes}`;
      }
    },
    {
      headerName: this.tr('Patient Details'), field: 'patient_name', flex: 2, minWidth: 220,
      cellRenderer: (params: any) => {
        const item = params.data;
        if (!item) return '';
        const initial = this.escHtml(String(item.patient_name || '?').charAt(0).toUpperCase());
        const alerts = (item.vitals_alerts || []).map((a: string) => this.escHtml(a)).join('\n');
        const vitalsBadge = item.has_abnormal_vitals
          ? `<div class="badge badge-error badge-outline gap-1 text-xs mt-1 font-semibold" title="${alerts}">${this.escHtml(this.tr('Abnormal Vitals'))}</div>`
          : '';
        return `<div class="flex items-center gap-3">
            <div class="w-10 h-10 rounded-full bg-neutral text-neutral-content flex items-center justify-center font-bold">` +
              `${initial}</div>
            <div>
              <div class="font-bold text-gray-800">${this.escHtml(item.patient_name)}</div>
              <div class="text-xs text-gray-500">${this.escHtml(this.tr('{age} years', { age: item.age }))} • ${this.escHtml(this.tr(String(item.gender || '')))}</div>
              ${vitalsBadge}
            </div>
          </div>`;
      }
    },
    {
      headerName: this.tr('Check-in Time'), flex: 1, minWidth: 140,
      valueGetter: (params: any) => params.data?.check_in_time || '',
      // The waiting time moves on while the stored time does not: redraw on every refresh.
      equals: () => false,
      cellRenderer: (params: any) => {
        const time = params.value ? new DatePipe('en-US').transform(params.value, 'shortTime') || '' : '';
        const wait = params.data?.status === 'waiting' && params.value
          ? `<div class="text-xs text-secondary font-bold">${this.escHtml(this.getWaitTime(params.value))} wait</div>`
          : '';
        return `<span class="font-mono text-sm text-gray-600">${this.escHtml(time)}</span>${wait}`;
      }
    },
    {
      headerName: this.tr('Status'), flex: 0.8, minWidth: 120,
      valueGetter: (params: any) => params.data?.status || '',
      cellRenderer: (params: any) => {
        const status = String(params.value || '');
        const label = this.tr(status.charAt(0).toUpperCase() + status.slice(1));
        const badge = status === 'in-consult' ? 'badge-primary' : 'badge-ghost';
        return `<span class="badge badge-lg gap-2 ${badge}"><span class="w-2 h-2 rounded-full bg-current"></span>${this.escHtml(label)}</span>`;
      }
    },
    {
      headerName: this.tr('Actions'), flex: 1.1, minWidth: 210, sortable: false, filter: false,
      cellRenderer: (params: any) => {
        const item = params.data;
        if (!item) return '';
        const action = this.primaryAction();
        const label = action === 'vitals' ? 'Record vitals' : item.active_encounter_id ? 'Resume Consult' : 'Start Consult';
        return `<div class="flex items-center gap-1">` +
          (action ? `<button data-action="${action}" class="btn btn-primary btn-sm">${this.escHtml(this.tr(label))}</button>` : '') +
          `<button data-action="menu" aria-label="More actions" class="btn btn-ghost btn-sm btn-square border border-gray-200">` +
          `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="12" cy="19" r="1.8"/></svg>` +
          `</button></div>`;
      },
      onCellClicked: (params: any) => {
        const action = (params.event?.target as HTMLElement)?.closest?.('[data-action]')?.getAttribute('data-action');
        const item = params.data;
        if (!action || !item) return;
        if (action === 'consult') this.startConsult(item);
        else if (action === 'vitals') this.openVitals(item);
        else if (action === 'menu') this.openRowMenu(item, params.event);
      }
    }
  ];

  constructor(
    private router: Router,
    private dataService: DataService,
    private dialogService: DialogService,
    private authService?: AuthService,
    private doctorPick?: DoctorPickService,
    private queueCountService?: QueueCountService,
    private ngZone?: NgZone,
    private server?: ServerConnectionService
  ) { }

  ngOnInit() {
    this.restoreMobileView();
    this.refreshQueue();
    this.refreshShareTokens();
    // Poll every 30 seconds
    this.refreshIntervalId = setInterval(() => this.refreshQueue(), 30000);
    // Scan & Share dock refreshes faster so accepted scans appear at once.
    this.sharePollId = setInterval(() => this.refreshShareTokens(), 5000);
    // On the clinic computer a scan shows as soon as it arrives from the
    // relay (#160); the poll stays for LAN browsers and as a fallback.
    this.stopShareListener = (window as any).electron?.cloud?.onAbdmShare?.(() => {
      const refresh = () => { void this.refreshShareTokens(); };
      if (this.ngZone) this.ngZone.run(refresh);
      else refresh();
    }) ?? null;
    // Server clients (#194): the live events stream says what changed.
    this.serverEvents = window.electron ? null : this.server?.events.subscribe((event) => {
      if (event.topic === 'queue' || event.topic === 'resync') void this.refreshQueue();
      if (event.topic === 'abdm.inbox' || event.topic === 'resync') void this.refreshShareTokens();
    }) ?? null;
  }

  openDisplay() {
    void this.router.navigate(['/display']);
  }

  ngOnDestroy() {
    if (this.refreshIntervalId) clearInterval(this.refreshIntervalId);
    if (this.sharePollId) clearInterval(this.sharePollId);
    this.stopShareListener?.();
    this.serverEvents?.unsubscribe();
  }

  private stopShareListener: (() => void) | null = null;
  private serverEvents: Subscription | null = null;

  shareTokens: any[] = [];
  sharePollId: any;
  acceptingTokenId: number | null = null;

  async refreshShareTokens() {
    try {
      const tokens = await this.dataService.invoke<any[]>('abdmGetShareTokens').catch(() => []);
      this.shareTokens = tokens || [];
    } catch (e) {
      console.error('Failed to load share tokens', e);
    }
  }

  @HostListener('document:keydown', ['$event'])
  onDocumentKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape' && this.rowMenu) {
      this.closeRowMenu();
      return;
    }
    this.acceptFirstTokenIfIdle(event);
  }

  // Spacebar accepts the oldest pending scan when the receptionist is not
  // typing, and no other modal owns the keyboard.
  acceptFirstTokenIfIdle(event: KeyboardEvent): boolean {
    if (event.key !== ' ') return false;
    const target = event.target as HTMLElement | null;
    const tag = (target?.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || target?.isContentEditable) return false;
    if (this.showTriageModal || this.showVitalsModal || this.shareTokens.length === 0 || this.acceptingTokenId != null) return false;
    event.preventDefault();
    void this.acceptShareToken(this.shareTokens[0]);
    return true;
  }

  async acceptShareToken(token: any) {
    if (!token || this.acceptingTokenId != null) return;
    this.acceptingTokenId = token.id;
    try {
      // One atomic server call: claim, match-or-create, and queue together.
      // Partial states (queued patient with a failed accept) are impossible.
      const result: any = await this.dataService.invoke(
        'abdmAcceptShareTokenAndCheckIn', { tokenId: token.id });
      if (result?.outcome === 'incomplete' && result?.patientId) {
        await this.dialogService.open({
          title: 'Details needed',
          message: 'Some essentials are missing. Opened the patient chart to complete them — the token stays pending.',
          type: 'info'
        });
        this.router.navigate(['/patients', result.patientId]);
      } else {
        await this.refreshQueue();
      }
      await this.refreshShareTokens();
    } catch (e) {
      console.error('Failed to accept share token', e);
      await this.dialogService.open({
        title: 'Could not check in',
        message: e instanceof Error && e.message ? e.message : 'Could not check in this token.',
        type: 'error'
      });
    } finally {
      this.acceptingTokenId = null;
    }
  }

  waitingCount(): number {
    return this.queue().filter((q: any) => q?.status === 'waiting').length;
  }

  inConsultCount(): number {
    return this.queue().filter((q: any) => q?.status === 'in-consult').length;
  }

  readonly urgency = URGENCY;
  readonly urgencyLevels = URGENCY_LEVELS;

  urgencyBadgeClass(level: unknown): string {
    return URGENCY[urgencyOf(level)].badge;
  }

  urgencyTextClass(level: unknown): string {
    return URGENCY[urgencyOf(level)].text;
  }

  urgencyLabel(level: unknown): string {
    return URGENCY[urgencyOf(level)].label;
  }

  /**
   * The main queue button by role. A nurse takes vitals and a receptionist
   * cannot consult. Custom roles keep the consultation button: the screen is
   * not told their permissions, and the server still checks.
   */
  primaryAction(): 'consult' | 'vitals' | null {
    let role: string | undefined;
    try { role = this.authService?.getUser()?.role; } catch { /* signed out */ }
    if (role === 'nurse') return 'vitals';
    return role === 'receptionist' ? null : 'consult';
  }

  // Row overflow menu (fixed overlay; grid rows clip inner dropdowns).
  rowMenu: { item: any; x: number; y: number } | null = null;
  private static readonly ROW_MENU_WIDTH = 224;

  // Queue removal asks for an optional audited reason.
  pendingRemoveId: number | null = null;
  showRemoveDialog = false;

  openRowMenu(item: any, event?: Event): void {
    const anchor = (event?.target as HTMLElement | undefined)?.closest?.('button');
    const rect = anchor?.getBoundingClientRect();
    const maxX = Math.max(8, window.innerWidth - QueueComponent.ROW_MENU_WIDTH - 8);
    const x = Math.min(rect?.left ?? maxX, maxX);
    const y = Math.min((rect?.bottom ?? 96) + 4, Math.max(8, window.innerHeight - 190));
    this.rowMenu = { item, x: Math.max(8, x), y };
  }

  closeRowMenu(): void {
    this.rowMenu = null;
  }

  /**
   * Queue removal is a granted desk action (doctor/receptionist/admin);
   * nurses hold no removeFromQueue grant, so the menu hides it for them
   * instead of serving a 403 dialog.
   */
  canRemoveFromQueue(): boolean {
    try {
      return this.authService?.getUser()?.role !== 'nurse';
    } catch {
      return true;
    }
  }

  menuAction(action: 'triage' | 'vitals' | 'remove'): void {
    const item = this.rowMenu?.item;
    this.closeRowMenu();
    if (!item) return;
    if (action === 'triage') this.openTriageModal(item);
    else if (action === 'vitals') this.openVitals(item);
    else if (action === 'remove') this.remove(item.id);
  }

  getItemUrgency(item: any): string {
    if (item?.urgency) return item.urgency;
    if (item?.priority >= 4) return 'immediate';
    if (item?.priority === 3) return 'urgent';
    if (item?.priority === 2) return 'priority';
    return 'routine';
  }

  private urgencyRank(level: unknown): number {
    switch (String(level || '').toLowerCase()) {
      case 'immediate': return 4;
      case 'urgent': return 3;
      case 'priority': return 2;
      default: return 1;
    }
  }

  async refreshQueue() {
    try {
      const data = await this.dataService.invoke<any>('getQueue');
      this.queue.set(data);
      this.queueCountService?.updateFrom(data);
      this.keepRowMenu(data);
    } catch (e) {
      console.error('Failed to load queue', e);
    }
  }

  /** An open row menu survives a refresh; it closes only if its patient has left the queue. */
  private keepRowMenu(rows: any[]): void {
    if (!this.rowMenu) return;
    const item = (rows || []).find((row) => row.id === this.rowMenu?.item?.id);
    if (item) this.rowMenu = { ...this.rowMenu, item };
    else this.closeRowMenu();
  }

  async startConsult(item: any) {
    try {
      let encounter: any;
      if (item.active_encounter_id) {
        encounter = await this.dataService.invoke<any>('resumeConsultation', { encounterId: item.active_encounter_id });
      } else {
        const startRequestId = this.startRequestIds.get(item.id) || newRequestId();
        this.startRequestIds.set(item.id, startRequestId);
        let doctorId: number | undefined;
        let attributionReason: string | undefined;
        const currentUser = this.authService?.getUser();
        if (currentUser?.role === 'admin') {
          const doctors = await this.dataService.invoke<any[]>('getDoctors').catch(() => []);
          if (!doctors || doctors.length === 0) {
            await this.dialogService.open({
              title: 'No responsible doctor',
              message: 'No active doctor on file. An admin consultation needs a licensed practitioner attached.',
              type: 'warning'
            });
            return;
          }
          // One doctor -> deterministic; several -> the admin explicitly picks the attending.
          const picked = this.doctorPick ? await this.doctorPick.request(doctors) : (doctors[0]?.id != null ? { id: doctors[0].id, reason: SOLE_PRACTITIONER_REASON } : null);
          if (picked == null) return;
          doctorId = picked.id;
          attributionReason = picked.reason;
        }
        encounter = await this.dataService.invoke<any>('beginConsultation', {
          patientId: item.patient_id,
          queueEntryId: item.id,
          startRequestId,
          ...(doctorId ? { doctorId } : {}),
          ...(attributionReason ? { attributionReason } : {})
        });
        this.startRequestIds.delete(item.id);
      }
      await this.refreshQueue();
      this.router.navigate(['/visit', item.patient_id], {
        state: { isConsulting: true, encounterId: encounter.id, patientName: item.patient_name }
      });
    } catch (e) {
      console.error('Could not start consultation', e);
      const raw = e instanceof Error ? e.message : '';
      // Another practitioner's in-progress encounter: denial by design
      // (clinical responsibility), so explain instead of dumping IPC framing.
      const taken = /responsible practitioner/i.test(raw);
      const refused = /forbidden|unauthorized/i.test(raw);
      const cause = raw ? String(raw.split('Error: ').pop()).trim() : '';
      // Refused on a consultation nobody has begun: it is the role, not a colleague.
      if (refused && !taken && !item.active_encounter_id) {
        await this.dialogService.open({
          title: this.tr('Cannot start consultation'),
          message: this.tr('Only a doctor or an admin can start a consultation.'),
          type: 'warning'
        });
        return;
      }
      const denied = taken || refused;
      await this.dialogService.open({
        title: denied ? 'Consultation in progress' : 'Error',
        message: denied
          ? 'This consultation was started by another practitioner. Only they, or the staff member who started it, can resume it.'
          : cause ? `Failed to start consultation: ${cause}` : 'Failed to start consultation',
        type: denied ? 'warning' : 'error'
      });
    }
  }

  remove(id: number) {
    // Reason is optional: triage history is preserved regardless, and the
    // audit trail records the reason when one is given.
    this.pendingRemoveId = id;
    this.showRemoveDialog = true;
  }

  async onRemoveDecided(reason: string | null): Promise<void> {
    this.showRemoveDialog = false;
    const id = this.pendingRemoveId;
    this.pendingRemoveId = null;
    if (id == null || reason === null) return;
    try {
      await this.dataService.invoke<any>('removeFromQueue', { id, reason: reason.trim() });
      this.refreshQueue();
    } catch (e) {
      console.error('Remove failed', e);
      await this.dialogService.open({
        title: 'Error',
        message: e instanceof Error && e.message
          ? `Failed to remove from queue: ${e.message}`
          : 'Failed to remove from queue',
        type: 'error'
      });
    }
  }

  getWaitTime(dateStr: string): string {
    if (!dateStr) return '';
    // Normalize SQL date space to T for reliable parsing
    const normalized = dateStr.replace(' ', 'T');
    const timestampStr = normalized.endsWith('Z') ? normalized : normalized + 'Z';
    const start = new Date(timestampStr).getTime();
    const now = new Date().getTime();

    if (isNaN(start)) return '';

    // If date is future (clock skew), return 0m
    if (start > now) return '0m';

    const diff = Math.floor((now - start) / 60000); // minutes
    if (diff < 60) return `${diff}m`;
    const h = Math.floor(diff / 60);
    const m = diff % 60;
    return `${h}h ${m}m`;
  }

  // Vitals Logic
  showVitalsModal = false;
  selectedPatientIdForVitals: number | null = null;
  selectedQueueEntryIdForVitals: number | null = null;
  selectedVisitIdForVitals: number | null = null;

  openVitals(item: any) {
    if (typeof item === 'number') {
      this.selectedPatientIdForVitals = item;
      this.selectedQueueEntryIdForVitals = null;
      this.selectedVisitIdForVitals = null;
    } else if (item && typeof item === 'object') {
      this.selectedPatientIdForVitals = item.patient_id;
      this.selectedQueueEntryIdForVitals = item.id;
      this.selectedVisitIdForVitals = item.active_encounter_id || null;
    }
    this.showVitalsModal = true;
  }

  closeVitalsModal() {
    this.showVitalsModal = false;
    this.selectedPatientIdForVitals = null;
    this.selectedQueueEntryIdForVitals = null;
    this.selectedVisitIdForVitals = null;
  }

  onVitalsSaved(_data: any) {
    this.closeVitalsModal();
  }

  // Triage Reassessment Logic
  showTriageModal = false;
  selectedQueueItem: any = null;
  selectedUrgency = 'routine';
  triageReason = '';
  triageHistory: any[] = [];
  savingTriage = false;

  async openTriageModal(item: any) {
    this.selectedQueueItem = item;
    this.selectedUrgency = item.urgency || 'routine';
    this.triageReason = '';
    this.showTriageModal = true;
    try {
      this.triageHistory = await this.dataService.invoke('getQueueTriageHistory', item.id);
    } catch {
      this.triageHistory = [];
    }
  }

  closeTriageModal() {
    this.showTriageModal = false;
    this.selectedQueueItem = null;
    this.triageReason = '';
    this.triageHistory = [];
  }

  async submitTriageReassessment() {
    if (!this.selectedQueueItem || !this.triageReason.trim()) return;
    this.savingTriage = true;
    try {
      await this.dataService.invoke('reassessQueueTriage', {
        queueId: this.selectedQueueItem.id,
        urgency: this.selectedUrgency,
        reason: this.triageReason.trim()
      });
      this.closeTriageModal();
      await this.refreshQueue();
    } catch (e: any) {
      await this.dialogService.open({
        title: 'Triage Update Failed',
        message: e.message || 'Could not update triage urgency',
        type: 'error'
      });
    } finally {
      this.savingTriage = false;
    }
  }
}
