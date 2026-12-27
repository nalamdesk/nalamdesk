import { Component, OnChanges } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { BillingPanelComponent } from '../shared/components/billing/billing-panel.component';
import { PaymentReceiptComponent } from '../shared/components/billing/payment-receipt.component';
import { STATE_CLASSES, STATE_LABELS, billingSummary, dbTime, localDay, rupees } from '../shared/components/billing/billing-state';
import { TranslatePipe } from '../i18n/t.pipe';

/**
 * One visit at the front desk: the charges, what is to pay, and one button.
 * The money rules are the billing panel's own; only the layout differs.
 */
@Component({
  selector: 'app-payment-desk',
  standalone: true,
  imports: [CommonModule, FormsModule, TranslatePipe, PaymentReceiptComponent],
  template: `
    <div class="bg-white border border-gray-200 rounded-lg shadow-sm p-5" data-testid="payment-desk">
      <div *ngIf="!visit && billingLoading" class="text-sm text-gray-500">{{ 'Loading…' | t }}</div>
      <p *ngIf="loadError" class="text-sm text-red-700" role="alert">{{ loadError | t }}
        <button type="button" (click)="load()" class="ml-2 font-semibold text-blue-700 hover:underline">{{ 'Retry' | t }}</button></p>

      <ng-container *ngIf="visit">
        <div class="flex items-start justify-between gap-3">
          <div class="min-w-0">
            <h2 class="text-lg font-bold text-gray-900 truncate">{{ visit.patient_name }}</h2>
            <p class="text-sm text-gray-600">
              <ng-container *ngIf="shown">{{ shown.number }} · </ng-container>{{ when }}
              <span *ngIf="visit.doctor_name"> · {{ visit.doctor_name }}</span>
            </p>
          </div>
          <div class="text-right shrink-0">
            <div class="text-sm text-gray-600">{{ visit.age }}<span *ngIf="visit.gender"> / {{ visit.gender }}</span></div>
            <span class="inline-block mt-1 px-2 py-0.5 rounded-full text-xs font-semibold" [ngClass]="stateClass" data-testid="desk-state">{{ stateLabel | t }}</span>
          </div>
        </div>

        <p *ngIf="visit.entered_in_error" class="mt-3 text-sm text-gray-700 bg-gray-100 rounded-md px-3 py-2">
          {{ 'This visit was entered in error. Refund any money taken, then void the invoice.' | t }}</p>
        <p *ngIf="summary?.state === 'refunded'" class="mt-3 text-sm text-gray-700 bg-red-50 rounded-md px-3 py-2">
          {{ 'Money was refunded on this visit. Take it again if it is still owed, or void the invoice.' | t }}</p>

        <!-- Charges -->
        <table class="w-full text-sm mt-4">
          <thead>
            <tr class="text-left text-xs text-gray-500 border-b border-gray-200">
              <th class="py-2 font-semibold">{{ 'Charge' | t }}</th>
              <th class="py-2 font-semibold text-center w-14">{{ 'Qty' | t }}</th>
              <th class="py-2 font-semibold text-right w-28">{{ 'Amount' | t }}</th>
            </tr>
          </thead>
          <tbody>
            <tr *ngFor="let item of shownItems" class="border-b border-gray-100">
              <td class="py-2">{{ item.description }}</td>
              <td class="py-2 text-center">{{ item.quantity }}</td>
              <td class="py-2 text-right">{{ money(item.amount) }}</td>
            </tr>
            <tr *ngIf="drafting && showFee" class="border-b border-gray-100" data-testid="fee-line">
              <td class="py-2"><label [for]="'desk-fee-' + visit.visit_id">{{ 'Consultation fee' | t }}</label></td>
              <td class="py-2 text-center">1</td>
              <td class="py-2 text-right">
                <input type="number" [id]="'desk-fee-' + visit.visit_id" [(ngModel)]="consultationFee" min="0" step="0.01"
                       class="border border-gray-300 rounded-md px-2 py-1 w-24 text-right text-sm max-md:min-h-11" />
              </td>
            </tr>
          </tbody>
        </table>

        <ng-container *ngIf="!visit.entered_in_error">
          <div *ngFor="let line of newChargeItems; let i = index" class="flex flex-wrap items-center gap-2 mt-2" data-testid="charge-line">
            <input [(ngModel)]="line.description" aria-label="Charge description" [placeholder]="'Charge description' | t"
                   class="flex-1 min-w-[140px] border border-gray-300 rounded-md px-2 py-1.5 text-sm max-md:min-h-11" />
            <input type="number" [(ngModel)]="line.quantity" aria-label="Quantity" min="1" step="1" class="w-16 border border-gray-300 rounded-md px-2 py-1.5 text-sm max-md:min-h-11" />
            <input type="number" [(ngModel)]="line.rate" aria-label="Rate" min="0" step="0.01" placeholder="₹" class="w-24 border border-gray-300 rounded-md px-2 py-1.5 text-sm max-md:min-h-11" />
            <button type="button" (click)="removeLine(i)" class="px-2 text-gray-500 hover:text-red-600 max-md:min-h-11" aria-label="Remove line">✕</button>
          </div>
          <p *ngIf="drafting && !showFee && !visit.fee_charged && !shown" class="text-sm text-gray-600 mt-2" data-testid="no-fee">
            {{ 'No consultation fee is set, so add a charge line to bill this visit. An admin can set the fee in Settings.' | t }}</p>
        </ng-container>

        <div class="flex items-center justify-between gap-3 mt-3">
          <button *ngIf="!visit.entered_in_error" type="button" (click)="addLine()" class="text-sm font-semibold text-blue-700 hover:underline max-md:min-h-11">+ {{ 'Add charge' | t }}</button>
          <div class="ml-auto text-xl font-bold text-gray-900" data-testid="to-pay">{{ headline | t }} {{ money(headlineAmount) }}</div>
        </div>

        <!-- Extra charges beside an invoice that is still owed go on a second invoice. -->
        <button *ngIf="target && newChargeItems.length" type="button" (click)="createInvoice()" [disabled]="billingLoading || !canCreate"
                class="mt-2 w-full px-3 py-2 text-sm font-semibold text-blue-700 border border-blue-200 rounded-md hover:bg-blue-50 disabled:opacity-50">
          {{ 'Put these charges on a new invoice' | t }}</button>

        <div *ngIf="openInvoices.length > 1" class="flex flex-wrap items-center gap-2 mt-3">
          <span class="text-xs font-semibold text-gray-600">{{ 'Paying' | t }}</span>
          <button type="button" *ngFor="let invoice of openInvoices; trackBy: trackById" (click)="targetId = invoice.id"
                  [attr.aria-pressed]="target?.id === invoice.id" class="px-2.5 py-1 rounded-md border text-xs font-semibold max-md:min-h-11"
                  [ngClass]="target?.id === invoice.id ? 'border-blue-600 bg-blue-50 text-blue-700' : 'border-gray-300 text-gray-700'">
            {{ invoice.number }} · {{ money(invoice.balance?.due) }}</button>
        </div>

        <!-- Payment -->
        <div *ngIf="target || (drafting && !summary?.billed) || (drafting && newChargeItems.length)" class="mt-4">
          <div class="text-xs font-semibold text-gray-600 mb-1">{{ 'Paid by' | t }}</div>
          <div class="grid grid-cols-3 gap-2" role="group" [attr.aria-label]="'Paid by' | t">
            <button type="button" *ngFor="let m of methods" (click)="method = m.value" [attr.aria-pressed]="method === m.value"
                    class="py-2 rounded-md border text-sm font-semibold max-md:min-h-11"
                    [ngClass]="method === m.value ? 'border-blue-600 bg-blue-50 text-blue-700' : 'border-gray-300 text-gray-700 hover:bg-gray-50'">{{ m.label }}</button>
          </div>
          <div class="flex gap-3 mt-3">
            <label class="w-24 sm:w-32 shrink-0 text-xs font-semibold text-gray-600">{{ 'Amount' | t }}
              <input type="number" [ngModel]="amount" (ngModelChange)="amount = $event" min="0" step="0.01" data-testid="desk-amount"
                     class="mt-1 w-full border border-gray-300 rounded-md px-3 py-2 text-sm font-normal text-gray-900 max-md:min-h-11" />
            </label>
            <label class="flex-1 min-w-0 text-xs font-semibold text-gray-600">{{ 'Reference (UPI or card)' | t }}
              <input [(ngModel)]="reference" [placeholder]="(method === 'cash' ? 'Not needed for cash' : 'UPI or card reference') | t"
                     class="mt-1 w-full border border-gray-300 rounded-md px-3 py-2 text-sm font-normal text-gray-900 max-md:min-h-11" />
            </label>
          </div>
          <p *ngIf="method !== 'cash' && !reference.trim()" class="mt-1 text-xs text-gray-500">{{ 'Without a reference this payment is listed for review in the daily close.' | t }}</p>
          <button type="button" (click)="take(true)" [disabled]="!canTake" data-testid="take-and-print"
                  class="mt-4 w-full py-2.5 rounded-md bg-blue-600 text-white text-sm font-semibold hover:bg-blue-700 disabled:opacity-50 max-md:min-h-11">
            {{ 'Take {amount} and print receipt' | t: { amount: money(amount) } }}</button>
          <button type="button" (click)="take(false)" [disabled]="!canTake" data-testid="take-only"
                  class="mt-1 w-full py-2 text-sm font-semibold text-gray-700 hover:underline disabled:opacity-50 max-md:min-h-11">
            {{ 'Take payment without printing' | t }}</button>
        </div>

        <!-- What has happened already: receipts, refunds, voids -->
        <div *ngIf="invoices.length" class="mt-5 border-t border-gray-200 pt-3" data-testid="desk-history">
          <h3 class="text-xs font-semibold text-gray-600 mb-2">{{ 'Invoices and receipts' | t }}</h3>
          <div *ngFor="let invoice of invoices; trackBy: trackById" class="mb-3 last:mb-0" data-testid="invoice">
            <div class="flex flex-wrap items-center justify-between gap-2 text-sm">
              <span class="font-semibold text-gray-800">{{ invoice.number }}
                <span class="font-normal text-gray-600">· {{ money(invoice.total) }} · {{ invoice.status }}</span></span>
              <button *ngIf="invoice.status !== 'voided'" type="button" (click)="toggleVoid(invoice)" class="text-xs text-gray-500 hover:text-red-600 hover:underline max-md:min-h-11">{{ 'Void' | t }}</button>
            </div>
            <p *ngIf="invoice.status === 'voided'" class="text-xs text-gray-500">{{ 'Voided' | t }}: {{ invoice.void_reason }}</p>
            <div *ngIf="voidingId === invoice.id" class="flex gap-2 mt-1">
              <input [(ngModel)]="voidReason[invoice.id]" aria-label="Void reason" [placeholder]="'Reason (required)' | t" class="flex-1 min-w-0 border border-gray-300 rounded-md px-2 py-1 text-sm max-md:min-h-11" />
              <button type="button" (click)="voidInvoice(invoice)" [disabled]="!(voidReason[invoice.id] || '').trim()" class="px-3 py-1 text-sm text-red-700 border border-red-200 rounded-md hover:bg-red-50 disabled:opacity-40">{{ 'Void invoice' | t }}</button>
            </div>
            <div *ngFor="let payment of invoice.payments" class="flex flex-wrap items-center justify-between gap-2 py-1 text-xs text-gray-700">
              <span><span class="font-mono">{{ payment.receipt_no }}</span>
                · {{ (payment.kind === 'reversal' ? 'Refunded' : 'Paid') | t }} {{ money(payment.amount) }} · {{ payment.method }}<span *ngIf="payment.reference"> · {{ payment.reference }}</span><span *ngIf="payment.reason" class="italic text-gray-500"> · {{ payment.reason }}</span></span>
              <span class="flex items-center gap-3">
                <button type="button" (click)="openReceipt(invoice, payment, true)" class="text-blue-700 hover:underline max-md:min-h-11">{{ 'Receipt' | t }}</button>
                <button type="button" *ngIf="payment.kind === 'payment'" (click)="refundPayment(payment)" class="text-gray-500 hover:text-red-600 hover:underline max-md:min-h-11">{{ (refundForm.paymentId === payment.id ? 'Cancel' : 'Refund') | t }}</button>
              </span>
            </div>
            <div *ngIf="isRefunding(invoice)" class="flex flex-wrap items-end gap-2 bg-red-50/60 rounded-md p-2 mt-1">
              <label class="text-xs font-semibold text-gray-600">{{ 'Refund amount' | t }}
                <input type="number" [(ngModel)]="refundForm.amount" min="0" step="0.01" class="block mt-1 w-28 border border-gray-300 rounded-md px-2 py-1 text-sm font-normal" />
              </label>
              <label class="flex-1 min-w-[150px] text-xs font-semibold text-gray-600">{{ 'Reason (required)' | t }}
                <input [(ngModel)]="refundForm.reason" class="block mt-1 w-full border border-gray-300 rounded-md px-2 py-1 text-sm font-normal" />
              </label>
              <button type="button" (click)="refundPayment(refundingPayment(invoice))" [disabled]="!refundForm.reason.trim()"
                      class="px-3 py-1.5 text-sm bg-red-600 text-white rounded-md hover:bg-red-700 disabled:opacity-50">{{ 'Confirm refund' | t }}</button>
            </div>
          </div>
        </div>
      </ng-container>
    </div>

    <app-payment-receipt *ngIf="showReceipt && receiptInvoice" [invoice]="receiptInvoice" [payment]="receiptPayment"
                         [reprint]="receiptReprint" [visit]="visit" [patientName]="patientName" [clinicName]="clinicName" (closed)="showReceipt = false"></app-payment-receipt>
  `
})
export class PaymentDeskComponent extends BillingPanelComponent implements OnChanges {
  readonly methods = [{ value: 'cash', label: 'Cash' }, { value: 'upi', label: 'UPI' }, { value: 'card', label: 'Card' }];
  readonly money = rupees;

  /** Which unpaid invoice the form pays, when there is more than one. */
  targetId: number | null = null;
  voidingId: number | null = null;
  /** True from the press until the money is recorded, so a second press does nothing. */
  taking = false;
  /** How the next, not yet invoiced, payment is made. */
  private draft: { amount: number | null; method: string; reference: string } = { amount: null, method: 'cash', reference: '' };
  private draftVisitId: number | null = null;

  override ngOnChanges(): void {
    if (this.visitId !== this.draftVisitId) {
      this.draftVisitId = this.visitId;
      this.draft = { amount: null, method: 'cash', reference: '' };
      this.targetId = null;
      this.voidingId = null;
    }
    super.ngOnChanges();
  }

  get summary() {
    return this.visit ? billingSummary(this.visit) : null;
  }

  get stateLabel(): string {
    return this.summary ? STATE_LABELS[this.summary.state] : '';
  }

  get stateClass(): string {
    return this.summary ? STATE_CLASSES[this.summary.state] : '';
  }

  get openInvoices(): any[] {
    return this.visit?.entered_in_error ? [] : this.invoices.filter((i) => i.status !== 'voided' && Number(i.balance?.due) > 0);
  }

  /** The invoice the payment form is for, if one is owed. */
  get target(): any {
    const open = this.openInvoices;
    return open.find((i) => i.id === this.targetId) ?? open[0] ?? null;
  }

  private get activeInvoices(): any[] {
    return this.invoices.filter((i) => i.status !== 'voided');
  }

  /** Nothing is owed on an invoice, so the screen is showing what the next one would hold. */
  get drafting(): boolean {
    return !!this.visit && !this.visit.entered_in_error && !this.target
      && (this.activeInvoices.length === 0 || this.newChargeItems.length > 0);
  }

  /** The invoice whose charges are on screen. */
  get shown(): any {
    if (this.target) return this.target;
    if (this.drafting) return null;
    return this.activeInvoices[this.activeInvoices.length - 1] ?? null;
  }

  get shownItems(): any[] {
    return this.shown?.items || [];
  }

  override get showFee(): boolean {
    return this.drafting && !this.visit.fee_charged && this.visit.suggested_fee > 0;
  }

  get headline(): string {
    return this.target || this.drafting ? 'To pay' : 'Paid';
  }

  get headlineAmount(): number {
    if (this.target) return Number(this.target.balance?.due || 0);
    if (this.drafting) return this.draftTotal;
    return this.summary?.paid ?? 0;
  }

  get when(): string {
    const at = dbTime(this.visit?.date);
    if (!at) return '';
    const time = at.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    return localDay(at) === localDay() ? time : `${at.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}, ${time}`;
  }

  get method(): string {
    return this.target ? this.payFormFor(this.target.id).method : this.draft.method;
  }
  set method(value: string) {
    if (this.target) this.payFormFor(this.target.id).method = value;
    else this.draft.method = value;
  }

  get reference(): string {
    return this.target ? this.payFormFor(this.target.id).reference : this.draft.reference;
  }
  set reference(value: string) {
    if (this.target) this.payFormFor(this.target.id).reference = value;
    else this.draft.reference = value;
  }

  /** Starts at what is owed; a smaller figure takes part of it. */
  get amount(): number | null {
    if (this.target) return this.payFormFor(this.target.id).amount;
    return this.draft.amount ?? this.draftTotal;
  }
  set amount(value: number | null) {
    if (this.target) this.payFormFor(this.target.id).amount = value;
    else this.draft.amount = value;
  }

  get canTake(): boolean {
    if (this.taking || this.billingLoading || !(Number(this.amount) > 0)) return false;
    return !!this.target || (this.canCreate && Number(this.amount) <= this.draftTotal);
  }

  addLine(): void {
    this.addChargeLine();
    this.draft.amount = null;
  }

  removeLine(index: number): void {
    this.removeChargeLine(index);
    this.draft.amount = null;
  }

  toggleVoid(invoice: any): void {
    this.voidingId = this.voidingId === invoice.id ? null : invoice.id;
  }

  /** Makes the invoice if there is none yet, records the money, then prints or not. */
  async take(print: boolean): Promise<void> {
    if (!this.canTake) return;
    this.taking = true;
    try {
      let invoice = this.target;
      if (!invoice) invoice = await this.invoiceDraft();
      if (!invoice) return;
      const payment = await this.recordPayment(invoice, print);
      if (!payment) return;
      this.ngZone.run(() => { this.draft = { amount: null, method: 'cash', reference: '' }; });
      // Printed once the receipt is on screen.
      if (print && this.showReceipt) setTimeout(() => this.printReceipt(), 100);
    } finally {
      this.ngZone.run(() => { this.taking = false; });
    }
  }

  private async invoiceDraft(): Promise<any> {
    const total = this.draftTotal;
    const { method, reference } = this.draft;
    const amount = Number(this.amount);
    const created = await this.createInvoice();
    const invoice = this.invoices.find((i) => i.id === created?.id);
    if (!invoice) return null;
    // Another desk billed part of this meanwhile: show the new figures, take nothing.
    if (Math.abs(Number(invoice.total) - total) > 0.009) {
      await this.dialogService.open({
        title: 'No payment taken',
        message: `The total is now ${rupees(invoice.total)}. Check it and take the payment again.`,
        type: 'error'
      });
      return null;
    }
    const form = this.payFormFor(invoice.id);
    Object.assign(form, { amount, method, reference });
    this.targetId = invoice.id;
    return invoice;
  }
}
