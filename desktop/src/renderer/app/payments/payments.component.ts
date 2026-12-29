import { Component, HostListener, NgZone, OnDestroy, OnInit, Optional, ViewChild, ViewEncapsulation } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { DataService } from '../services/api.service';
import { ServerConnectionService } from '../services/server-connection.service';
import { DialogService } from '../shared/services/dialog.service';
import { DialogDirective } from '../shared/directives/dialog.directive';
import { PaymentReceiptComponent } from '../shared/components/billing/payment-receipt.component';
import { documentName, finishPrint, preparePrint } from '../shared/print/print';
import { STATE_CLASSES, STATE_LABELS, BillingSummary, billingSummary, dbTime, localDay, rupees } from '../shared/components/billing/billing-state';
import { TranslatePipe } from '../i18n/t.pipe';
import { PaymentDeskComponent } from './payment-desk.component';
import { LoadingValueComponent } from '../shared/components/loading/loading.component';

export type PaymentTab = 'collect' | 'paid' | 'all';
export interface PaymentRow { visit: any; summary: BillingSummary; }

@Component({
  selector: 'app-payments',
  standalone: true,
  imports: [CommonModule, FormsModule, TranslatePipe, DialogDirective, PaymentDeskComponent, PaymentReceiptComponent, LoadingValueComponent],
  template: `
    <div class="h-full overflow-y-auto bg-slate-50 p-4 md:p-6">
      <div class="flex flex-wrap items-center gap-3 mb-4">
        <div class="mr-auto">
          <h1 class="text-2xl font-bold text-gray-900">{{ 'Payments' | t }}</h1>
          <p class="text-sm text-gray-600" data-testid="payments-summary">
            {{ day | date:'d MMMM y' }} · <ng-container *ngIf="!loading || rows.length">{{ '{n} to collect' | t: { n: count('collect') } }}</ng-container><app-loading-value *ngIf="loading && !rows.length"></app-loading-value>
            <span *ngIf="close"> · {{ '{amount} collected' | t: { amount: money(close.collected) } }}</span>
          </p>
        </div>
        <label class="flex items-center gap-2 text-sm text-gray-600">{{ 'Day' | t }}
          <input type="date" [ngModel]="day" (ngModelChange)="setDay($event)" [max]="today()" data-testid="payments-day"
                 class="border border-gray-300 rounded-md px-2 py-1.5 text-sm bg-white max-md:min-h-11" />
        </label>
        <button type="button" *ngIf="close" (click)="showClose()" class="px-3 py-2 text-sm font-semibold text-gray-800 bg-white border border-gray-300 rounded-md hover:bg-gray-50 max-md:min-h-11">
          {{ 'Daily close' | t }}<span *ngIf="close?.review?.length" class="ml-2 px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-800 text-xs">{{ close.review.length }}</span></button>
        <button type="button" *ngIf="close" (click)="printClose()" class="px-3 py-2 text-sm font-semibold text-gray-800 bg-white border border-gray-300 rounded-md hover:bg-gray-50 disabled:opacity-50 max-md:min-h-11">
          {{ 'Print daily close' | t }}</button>
      </div>

      <p *ngIf="loadError" class="text-sm text-red-700 mb-3" role="alert">{{ loadError | t }}
        <button type="button" (click)="reload()" class="ml-2 font-semibold text-blue-700 hover:underline">{{ 'Retry' | t }}</button></p>

      <div class="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(360px,420px)] items-start">
        <!-- Who -->
        <section class="bg-white border border-gray-200 rounded-lg shadow-sm min-w-0" [class.max-lg:hidden]="selectedId !== null">
          <div class="flex flex-wrap items-center gap-2 p-3 border-b border-gray-200">
            <div class="flex gap-1" role="group" [attr.aria-label]="'Show' | t">
              <button type="button" *ngFor="let item of tabs" (click)="tab = item.value" [attr.aria-pressed]="tab === item.value"
                      class="px-3 py-1.5 rounded-md text-sm font-semibold border max-md:min-h-11"
                      [ngClass]="tab === item.value ? 'border-blue-600 bg-blue-50 text-blue-700' : 'border-transparent text-gray-600 hover:bg-gray-100'">
                {{ item.label | t }}<span *ngIf="item.value !== 'all' && (!loading || rows.length)"> ({{ count(item.value) }})</span></button>
            </div>
            <input type="search" [(ngModel)]="search" [placeholder]="'Name or invoice' | t" [attr.aria-label]="'Search by name or invoice number' | t"
                   class="ml-auto w-full sm:w-56 border border-gray-300 rounded-md px-3 py-1.5 text-sm max-md:min-h-11" />
          </div>

          <p *ngIf="loading && !rows.length" class="p-6 text-center text-sm text-gray-500">{{ 'Loading…' | t }}</p>
          <p *ngIf="!loading && !visibleRows.length && !loadError" class="p-6 text-center text-sm text-gray-600" data-testid="payments-empty">{{ emptyText | t }}</p>

          <table *ngIf="visibleRows.length" class="w-full text-sm" data-testid="payments-list">
            <thead>
              <tr class="text-left text-xs text-gray-500 bg-gray-50 border-b border-gray-200">
                <th class="px-3 py-2 font-semibold">{{ 'Patient' | t }}</th>
                <th class="px-3 py-2 font-semibold max-sm:hidden">{{ 'Visit' | t }}</th>
                <th class="px-3 py-2 font-semibold">{{ 'Status' | t }}</th>
                <th class="px-3 py-2 font-semibold text-right">{{ (tab === 'paid' ? 'Paid' : 'To pay') | t }}</th>
              </tr>
            </thead>
            <tbody>
              <tr *ngFor="let row of visibleRows; trackBy: trackRow" (click)="select(row)" class="border-b border-gray-100 last:border-0 cursor-pointer"
                  [ngClass]="selectedId === row.visit.visit_id ? 'bg-blue-50' : 'hover:bg-gray-50'">
                <td class="px-3 py-3 font-semibold text-gray-900">
                  <button type="button" (click)="select(row); $event.stopPropagation()" [attr.aria-pressed]="selectedId === row.visit.visit_id"
                          class="text-left font-semibold">{{ row.visit.patient_name }}</button>
                  <div class="sm:hidden text-xs font-normal text-gray-500">{{ row.visit.doctor_name }} · {{ time(row.visit.date) | date:'shortTime' }}</div>
                </td>
                <td class="px-3 py-3 text-gray-600 max-sm:hidden">{{ row.visit.doctor_name }}<span *ngIf="row.visit.doctor_name"> · </span>{{ time(row.visit.date) | date:'shortTime' }}</td>
                <td class="px-3 py-3"><span class="inline-block px-2 py-0.5 rounded-full text-xs font-semibold whitespace-nowrap" [ngClass]="classes[row.summary.state]">{{ labels[row.summary.state] | t }}</span></td>
                <td class="px-3 py-3 text-right font-semibold text-gray-900 whitespace-nowrap">{{ rowAmount(row) }}</td>
              </tr>
            </tbody>
          </table>
        </section>

        <!-- One visit -->
        <section [class.max-lg:hidden]="selectedId === null" class="min-w-0">
          <button type="button" (click)="selectedId = null" class="lg:hidden mb-2 text-sm font-semibold text-blue-700 min-h-11">← {{ 'Back to the list' | t }}</button>
          <app-payment-desk *ngIf="selectedId !== null" [visitId]="selectedId" [patientName]="selectedName" (changed)="reload()"></app-payment-desk>
          <div *ngIf="selectedId === null" class="bg-white border border-gray-200 rounded-lg shadow-sm p-6 text-center text-sm text-gray-600">
            {{ 'Choose a patient to take payment.' | t }}</div>
        </section>
      </div>

      <!-- Daily close: ledger-derived reconciliation -->
      <section id="daily-close" *ngIf="close" class="daily-close-sheet mt-4 bg-white border border-gray-200 rounded-lg shadow-sm p-5 scroll-mt-4"
               [class.daily-close-print]="printing" data-testid="daily-close">
        <div class="flex flex-wrap items-baseline justify-between gap-2 mb-3">
          <div>
            <h2 class="text-lg font-bold text-gray-900">{{ 'Daily close' | t }} · {{ close.date | date:'d MMMM y' }}</h2>
            <p class="text-xs text-gray-500"><span *ngIf="clinicName">{{ clinicName }} · </span>{{ 'Derived from payment transactions, not stored totals.' | t }}</p>
          </div>
          <div class="text-right"><span class="text-xs font-semibold text-gray-600 mr-2">{{ 'Collected' | t }}</span>
            <span class="text-2xl font-bold text-gray-900" data-testid="collected">{{ money(close.collected) }}</span></div>
        </div>
        <div class="grid gap-4 md:grid-cols-2">
          <div>
            <h3 class="text-xs font-semibold text-gray-600 mb-1">{{ 'By method' | t }}</h3>
            <div *ngFor="let entry of close.byMethod" class="flex justify-between text-sm py-1 border-b border-dashed border-gray-200">
              <span class="text-gray-700">{{ entry.method }} <span class="text-gray-500">({{ entry.kind }} × {{ entry.count }})</span></span>
              <span>{{ entry.kind === 'reversal' ? '−' : '' }}{{ money(entry.total) }}</span>
            </div>
            <p *ngIf="!close.byMethod?.length" class="text-sm text-gray-500">{{ 'No payments recorded on this day.' | t }}</p>
          </div>
          <div>
            <h3 class="text-xs font-semibold text-gray-600 mb-1">{{ 'Invoices created' | t }}</h3>
            <div *ngFor="let row of close.invoices" class="flex justify-between text-sm py-1 border-b border-dashed border-gray-200">
              <span class="text-gray-700">{{ row.status }} × {{ row.count }}</span>
              <span>{{ money(row.total) }}</span>
            </div>
            <p *ngIf="!close.invoices?.length" class="text-sm text-gray-500">{{ 'None on this day.' | t }}</p>
          </div>
        </div>
        <div class="mt-4">
          <h3 class="text-xs font-semibold text-gray-600 mb-1">{{ 'Needs review' | t }} ({{ close.review?.length || 0 }})</h3>
          <button type="button" *ngFor="let r of close.review" (click)="openReview(r)" data-testid="review-line"
                  class="w-full flex justify-between gap-2 text-left text-sm py-2 border-b border-dashed border-gray-200 hover:bg-gray-50 max-md:min-h-11">
            <span class="text-gray-700">{{ r.receipt_no || '#' + r.id }} · {{ r.kind }} {{ money(r.amount) }} ({{ r.method }}) → {{ r.invoice_number || '#' + r.invoice_id }}<span *ngIf="r.reason" class="text-gray-500"> · {{ r.reason }}</span></span>
            <span *ngIf="!r.reference && r.method !== 'cash'" class="text-amber-700 font-semibold shrink-0">{{ 'missing ref' | t }}</span>
          </button>
          <p *ngIf="!close.review?.length" class="text-sm text-green-700">{{ 'Clean: nothing to review.' | t }}</p>
        </div>
      </section>
    </div>

    <app-payment-receipt *ngIf="receipt" [invoice]="receipt.invoice" [payment]="receipt.payment" [reprint]="true"
                         [visit]="receipt.visit" [patientName]="receipt.patientName" [clinicName]="clinicName" (closed)="receipt = null"></app-payment-receipt>
  `,
  // Global: printing the close has to hide the rest of the app around it.
  encapsulation: ViewEncapsulation.None,
  styles: [`
    @media print {
      body:has(.daily-close-print) *:not(:has(.daily-close-print)):not(.daily-close-print):not(.daily-close-print *) { display: none !important; }
      body:has(.daily-close-print), body:has(.daily-close-print) *:has(.daily-close-print) {
        display: block !important; position: static !important; overflow: visible !important;
        height: auto !important; max-height: none !important; margin: 0 !important; padding: 0 !important; background: white !important;
      }
      .daily-close-print { border: 0 !important; box-shadow: none !important; }
    }
  `]
})
export class PaymentsComponent implements OnInit, OnDestroy {
  readonly tabs: { value: PaymentTab; label: string }[] = [
    { value: 'collect', label: 'To collect' }, { value: 'paid', label: 'Paid' }, { value: 'all', label: 'All' }
  ];
  readonly labels = STATE_LABELS;
  readonly classes = STATE_CLASSES;
  readonly money = rupees;
  readonly time = dbTime;

  day = localDay();
  tab: PaymentTab = 'collect';
  search = '';
  rows: PaymentRow[] = [];
  close: any = null;
  clinicName = '';
  loading = false;
  loadError = '';
  selectedId: number | null = null;
  selectedName = '';
  printing = false;
  receipt: { invoice: any; payment: any; patientName: string; visit?: any } | null = null;

  @ViewChild(PaymentDeskComponent) desk?: PaymentDeskComponent;

  private timer: ReturnType<typeof setInterval> | null = null;
  private serverEvents: { unsubscribe(): void } | null = null;

  constructor(private dataService: DataService, private ngZone: NgZone, private dialogService: DialogService,
    @Optional() private server?: ServerConnectionService) { }

  today(): string {
    return localDay();
  }

  ngOnInit(): void {
    void this.reload();
    // Visits finish and other desks take money while this page is open.
    this.timer = setInterval(() => void this.reload(), 30000);
    this.serverEvents = window.electron ? null : this.server?.events?.subscribe((event) => {
      if (['billing', 'clinical', 'queue', 'data', 'resync'].includes(event.topic)) void this.reload();
    }) ?? null;
  }

  ngOnDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.serverEvents?.unsubscribe();
    finishPrint();
  }

  setDay(day: string): void {
    // A cleared date box means today.
    const next = day || localDay();
    if (next === this.day) return;
    this.day = next;
    this.rows = [];
    this.close = null;
    this.selectedId = null;
    void this.reload();
  }

  async reload(): Promise<void> {
    const day = this.day;
    this.loading = true;
    try {
      const [visits, close, settings] = await Promise.all([
        this.dataService.invoke<any[]>('getBillingVisits', { date: day }),
        // The daily close is admin-only; without it the day's bills still load.
        this.dataService.invoke<any>('getDailyClose', day).catch(() => null),
        this.dataService.invoke<any>('getPublicSettings').catch(() => null)
      ]);
      this.ngZone.run(() => {
        if (day !== this.day) return;
        this.rows = (visits || []).map((visit) => ({ visit, summary: billingSummary(visit) }));
        this.close = close || null;
        if (settings?.clinic_name) this.clinicName = settings.clinic_name;
        this.loading = false;
        this.loadError = '';
        this.refreshDesk();
      });
    } catch (e) {
      console.error(e);
      this.ngZone.run(() => {
        if (day !== this.day) return;
        this.loading = false;
        this.loadError = 'Payments could not be loaded.';
      });
    }
  }

  /** Reloads the open visit only when another screen has changed its money. */
  private refreshDesk(): void {
    const desk = this.desk;
    if (!desk || desk.taking || desk.billingLoading || !desk.visit) return;
    const row = this.rows.find((r) => r.visit.visit_id === desk.visitId);
    const signature = (invoices: any[]) => (invoices || []).map((i) => `${i.id}:${i.status}:${i.balance?.paid}`).join('|');
    if (row && signature(row.visit.invoices) !== signature(desk.invoices)) void desk.load();
  }

  count(tab: PaymentTab): number {
    return this.rows.filter((row) => this.inTab(row, tab)).length;
  }

  private inTab(row: PaymentRow, tab: PaymentTab): boolean {
    if (tab === 'all') return true;
    return tab === 'collect' ? row.summary.toCollect : row.summary.state === 'paid';
  }

  get visibleRows(): PaymentRow[] {
    const term = this.search.trim().toLowerCase();
    // A search looks across every tab, so a paid invoice is found from "To collect".
    if (!term) return this.rows.filter((row) => this.inTab(row, this.tab));
    return this.rows.filter((row) => [row.visit.patient_name, ...(row.visit.invoices || []).map((i: any) => i.number)]
      .some((value) => String(value ?? '').toLowerCase().includes(term)));
  }

  get emptyText(): string {
    if (this.search.trim()) return 'No patient or invoice matches on this day.';
    if (!this.rows.length) return 'No finished visits on this day.';
    return this.tab === 'paid' ? 'No payments yet.' : 'Nothing to collect.';
  }

  /** A dash rather than ₹0 where there is nothing left to take. */
  rowAmount(row: PaymentRow): string {
    if (this.tab === 'paid') return rupees(row.summary.paid);
    return row.summary.toPay > 0 ? rupees(row.summary.toPay) : '—';
  }

  trackRow(_: number, row: PaymentRow): number {
    return row.visit.visit_id;
  }

  select(row: PaymentRow): void {
    this.selectedId = row.visit.visit_id;
    this.selectedName = row.visit.patient_name;
  }

  showClose(): void {
    document.getElementById('daily-close')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  printClose(): void {
    this.printing = true;
    // Printed once the page knows it is the close that is wanted.
    setTimeout(() => {
      preparePrint(documentName('Daily-close', this.clinicName, this.close?.date));
      window.print();
    }, 50);
  }

  @HostListener('window:afterprint')
  onPrinted(): void {
    this.printing = false;
  }

  /** A review line may belong to an earlier day's visit, so it is fetched by visit. */
  async openReview(line: any): Promise<void> {
    try {
      const rows = await this.dataService.invoke<any[]>('getBillingVisits', { visitId: line.visit_id });
      const invoice = rows?.[0]?.invoices?.find((i: any) => i.id === line.invoice_id);
      const payment = invoice?.payments?.find((p: any) => p.id === line.id);
      if (!payment) throw new Error('This receipt could not be opened.');
      this.ngZone.run(() => { this.receipt = { invoice, payment, patientName: rows[0].patient_name, visit: rows[0] }; });
    } catch (e) {
      console.error(e);
      await this.dialogService.open({ title: 'Receipt not opened', message: 'This receipt could not be opened.', type: 'error' });
    }
  }
}
