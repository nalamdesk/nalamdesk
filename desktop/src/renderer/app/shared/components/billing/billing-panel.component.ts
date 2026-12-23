import { Component, Input, NgZone, OnChanges, ViewEncapsulation } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { DataService } from '../../../services/api.service';
import { DialogService } from '../../services/dialog.service';
import { ToastService } from '../../services/toast.service';
import { TranslatePipe } from '../../../i18n/t.pipe';
import { DialogDirective } from '../../directives/dialog.directive';

export interface PayForm {
  amount: number | null;
  method: string;
  reference: string;
  /** The amount due when the form was last filled. */
  due?: number;
  /** One key per distinct payment, so a retry never records it twice. */
  key?: { id: string; of: string };
}

export interface ChargeLine { description: string; quantity: number | null; rate: number | null; }

/** Invoices, payments, refunds and receipts for one finished visit. */
@Component({
  selector: 'app-billing-panel',
  standalone: true,
  imports: [CommonModule, FormsModule, TranslatePipe, DialogDirective],
  template: `
    <div *ngIf="billingLoading && invoices.length === 0" class="text-sm text-gray-500">Loading invoices…</div>

    <div *ngFor="let invoice of invoices; trackBy: trackById" class="border border-gray-200 rounded-lg mb-3 overflow-hidden" data-testid="invoice">
        <div class="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 bg-gray-50">
            <div class="flex items-center gap-2">
                <span class="font-mono font-bold text-sm text-gray-800">{{ invoice.number }}</span>
                <span class="px-2 py-0.5 rounded uppercase text-[10px] max-md:text-xs font-bold"
                      [ngClass]="invoice.status === 'paid' ? 'bg-green-100 text-green-700' : invoice.status === 'voided' ? 'bg-gray-200 text-gray-600' : invoice.status === 'refunded' ? 'bg-red-100 text-red-700' : invoice.status === 'partial' ? 'bg-amber-100 text-amber-700' : 'bg-blue-100 text-blue-700'">{{ invoice.status }}</span>
            </div>
            <div class="text-sm text-gray-600">Total <span class="font-mono font-bold text-gray-800">₹{{ invoice.total }}</span>
                · Paid <span class="font-mono text-gray-800">₹{{ invoice.balance?.paid }}</span>
                · Due <span class="font-mono font-bold" [ngClass]="invoice.balance?.due > 0 ? 'text-red-600' : 'text-green-700'">₹{{ invoice.balance?.due }}</span></div>
        </div>
        <div class="px-4 py-2 text-xs text-gray-600">
            <div *ngFor="let item of invoice.items" class="flex justify-between py-0.5">
                <span>{{ item.description }} × {{ item.quantity }}</span>
                <span class="font-mono">₹{{ item.amount }}</span>
            </div>
            <div *ngIf="invoice.discount > 0" class="flex justify-between py-0.5"><span>Discount</span><span class="font-mono">−₹{{ invoice.discount }}</span></div>
            <div *ngIf="invoice.tax > 0" class="flex justify-between py-0.5"><span>Tax</span><span class="font-mono">+₹{{ invoice.tax }}</span></div>
        </div>
        <div class="px-4 py-2 border-t border-gray-100">
            <div *ngFor="let payment of invoice.payments" class="flex flex-wrap items-center justify-between gap-2 py-1.5 text-xs border-b border-dashed border-gray-100 last:border-0">
                <div>
                    <span class="font-mono font-bold text-gray-700">{{ payment.receipt_no }}</span>
                    <span class="ml-2 px-1.5 py-0.5 rounded uppercase text-[10px] max-md:text-xs font-bold"
                          [ngClass]="payment.kind === 'reversal' ? 'bg-red-100 text-red-700' : 'bg-green-100 text-green-700'">{{ payment.kind }}</span>
                    <span class="ml-2 font-mono">₹{{ payment.amount }}</span>
                    <span class="ml-2 text-gray-500">{{ payment.method }}<span *ngIf="payment.reference"> · {{ payment.reference }}</span></span>
                    <span *ngIf="payment.reason" class="ml-2 text-gray-500 italic">{{ payment.reason }}</span>
                </div>
                <div class="flex items-center gap-2">
                    <button type="button" *ngIf="payment.kind === 'payment'" (click)="openReceipt(invoice, payment, true)" class="max-md:min-h-11 text-blue-600 hover:underline">Receipt</button>
                    <button type="button" *ngIf="payment.kind === 'payment'" (click)="refundPayment(payment)" class="max-md:min-h-11 text-gray-500 hover:text-red-600 hover:underline">{{ refundForm.paymentId === payment.id ? 'Cancel' : 'Refund' }}</button>
                </div>
            </div>
            <div *ngIf="isRefunding(invoice)"
                 class="flex flex-wrap items-end gap-2 py-2 bg-red-50/50 rounded px-2 mt-1">
                <div>
                    <label class="block text-[11px] max-md:text-xs font-bold text-gray-500 uppercase">Refund amount</label>
                    <input type="number" aria-label="Refund amount" [(ngModel)]="refundForm.amount" min="0" step="0.01" class="border p-1.5 rounded text-sm font-mono w-28" />
                </div>
                <div class="flex-1 min-w-[180px]">
                    <label class="block text-[11px] max-md:text-xs font-bold text-gray-500 uppercase">Reason (required)</label>
                    <input [(ngModel)]="refundForm.reason" aria-label="Refund reason" placeholder="Why is this refunded?" class="w-full border p-1.5 rounded text-sm" />
                </div>
                <button type="button" (click)="refundPayment(refundingPayment(invoice))" class="px-3 py-1.5 text-sm bg-red-600 text-white rounded hover:bg-red-700">Confirm refund</button>
            </div>
            <div *ngIf="invoice.status !== 'paid' && invoice.status !== 'voided'" class="flex flex-wrap items-end gap-2 pt-2">
                <div>
                    <label class="block text-[11px] max-md:text-xs font-bold text-gray-500 uppercase">Amount</label>
                    <input type="number" aria-label="Amount" [(ngModel)]="payFormFor(invoice.id).amount" min="0" step="0.01" placeholder="0.00" class="border p-1.5 rounded text-sm font-mono w-28" />
                </div>
                <div>
                    <label class="block text-[11px] max-md:text-xs font-bold text-gray-500 uppercase">Method</label>
                    <select aria-label="Method" [(ngModel)]="payFormFor(invoice.id).method" class="border p-1.5 rounded text-sm bg-white">
                        <option value="cash">Cash</option>
                        <option value="upi">UPI</option>
                        <option value="card">Card</option>
                    </select>
                </div>
                <div class="flex-1 min-w-[140px]">
                    <label class="block text-[11px] max-md:text-xs font-bold text-gray-500 uppercase">Reference</label>
                    <input aria-label="Reference" [(ngModel)]="payFormFor(invoice.id).reference"
                           [placeholder]="(payFormFor(invoice.id).method === 'cash' ? 'Txn / bill no.' : 'UPI or card reference') | t" class="w-full border p-1.5 rounded text-sm font-mono" />
                </div>
                <button type="button" (click)="recordPayment(invoice)" [disabled]="billingLoading" class="max-md:min-h-11 px-4 py-1.5 text-sm bg-blue-600 text-white font-medium rounded hover:bg-blue-700 disabled:opacity-50">Record payment</button>
                <p *ngIf="payFormFor(invoice.id).method !== 'cash' && !payFormFor(invoice.id).reference.trim()" class="w-full text-[11px] max-md:text-xs text-gray-500">{{ 'Without a reference this payment is listed for review in the daily close.' | t }}</p>
            </div>
            <div class="flex flex-wrap items-center justify-between gap-2 pt-2">
                <button type="button" (click)="openReceipt(invoice, lastPayment(invoice), true)" [disabled]="!lastPayment(invoice)" class="max-md:min-h-11 text-xs text-blue-600 hover:underline disabled:opacity-40">Print last receipt</button>
                <div *ngIf="invoice.status !== 'voided'" class="flex items-center gap-2">
                    <input [(ngModel)]="voidReason[invoice.id]" aria-label="Void reason" placeholder="Void reason" class="border p-1.5 rounded text-xs w-40" />
                    <button type="button" (click)="voidInvoice(invoice)" [disabled]="!(voidReason[invoice.id] || '').trim()" class="max-md:min-h-11 text-xs text-red-600 border border-red-200 hover:bg-red-50 px-2.5 py-1 rounded disabled:opacity-40">Void</button>
                </div>
                <span *ngIf="invoice.status === 'voided'" class="text-xs text-gray-500 italic">Voided: {{ invoice.void_reason }}</span>
            </div>
        </div>
    </div>

    <p *ngIf="loadError" class="text-sm text-red-700" role="alert">{{ loadError | t }}
      <button type="button" (click)="load()" class="ml-2 font-semibold text-blue-700 hover:underline">{{ 'Retry' | t }}</button></p>

    <div *ngIf="visit" class="border-t pt-3 mt-1">
        <div class="text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">New invoice for this visit</div>
        <div *ngIf="showFee" class="flex flex-wrap items-center gap-2 mb-2" data-testid="fee-line">
            <label class="flex-1 min-w-[180px] text-sm text-gray-700" [for]="'fee-' + visit.visit_id">{{ 'Consultation fee' | t }}</label>
            <input type="number" [id]="'fee-' + visit.visit_id" [(ngModel)]="consultationFee" min="0" step="0.01" class="border p-1.5 rounded text-sm font-mono w-28" />
        </div>
        <p *ngIf="visit.fee_charged" class="text-xs text-gray-600 mb-2">{{ 'The consultation fee is already on an invoice for this visit.' | t }}</p>
        <p *ngIf="!visit.fee_charged && !showFee" class="text-xs text-gray-600 mb-2" data-testid="no-fee">{{ 'No consultation fee is set, so add a charge line to bill this visit. An admin can set the fee in Settings.' | t }}</p>
        <div *ngFor="let line of newChargeItems; let i = index" class="flex flex-wrap items-end gap-2 mb-2">
            <div class="flex-1 min-w-[180px]">
                <input [(ngModel)]="line.description" aria-label="Charge description" placeholder="Charge description" class="w-full border p-1.5 rounded text-sm" />
            </div>
            <div>
                <input type="number" [(ngModel)]="line.quantity" aria-label="Quantity" min="1" step="1" placeholder="Qty" class="border p-1.5 rounded text-sm font-mono w-20" />
            </div>
            <div>
                <input type="number" [(ngModel)]="line.rate" aria-label="Rate" min="0" step="0.01" placeholder="Rate ₹" class="border p-1.5 rounded text-sm font-mono w-28" />
            </div>
            <button type="button" (click)="removeChargeLine(i)" class="text-gray-400 hover:text-red-600 text-sm px-2" aria-label="Remove line">✕</button>
        </div>
        <div class="flex flex-wrap items-center gap-2">
            <button type="button" (click)="addChargeLine()" class="max-md:min-h-11 text-sm text-blue-600 border border-blue-200 hover:bg-blue-50 px-3 py-1.5 rounded">+ Charge line</button>
            <button type="button" (click)="createInvoice()" [disabled]="billingLoading || !canCreate" class="max-md:min-h-11 px-4 py-1.5 text-sm bg-blue-600 text-white font-medium rounded hover:bg-blue-700 disabled:opacity-50">Create invoice</button>
            <span *ngIf="canCreate" class="text-sm font-semibold text-gray-800" data-testid="draft-total">{{ 'Total' | t }} <span class="font-mono">₹{{ draftTotal }}</span></span>
        </div>
    </div>

    <!-- Receipt -->
    <div *ngIf="showReceipt && receiptInvoice" appDialog (appDialogClose)="showReceipt = false" class="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4 billing-receipt-print">
      <div class="bg-white rounded-lg shadow-xl w-full max-w-md max-h-[90vh] overflow-y-auto">
        <div class="p-8 relative">
          <div *ngIf="receiptReprint" class="absolute inset-0 flex items-center justify-center pointer-events-none">
            <span class="text-6xl font-black text-gray-200 rotate-[-20deg] tracking-widest">DUPLICATE</span>
          </div>
          <div class="text-center border-b pb-4 mb-4">
            <h2 class="text-xl font-bold text-gray-900">{{ clinicName || 'Clinic' }}</h2>
            <p class="text-xs text-gray-500">Payment receipt{{ receiptReprint ? ' (reprint)' : '' }}</p>
          </div>
          <div class="text-sm space-y-1 mb-4">
            <div class="flex justify-between"><span class="text-gray-500">Invoice</span><span class="font-mono font-bold">{{ receiptInvoice.number }}</span></div>
            <div class="flex justify-between"><span class="text-gray-500">Receipt</span><span class="font-mono font-bold">{{ receiptPayment?.receipt_no || '—' }}</span></div>
            <div class="flex justify-between"><span class="text-gray-500">Patient</span><span class="font-medium">{{ patientName }}</span></div>
            <div class="flex justify-between"><span class="text-gray-500">Date</span><span>{{ time(receiptPayment?.created_at || receiptInvoice.created_at) | date:'medium' }}</span></div>
          </div>
          <table class="w-full text-sm mb-4">
            <thead><tr class="text-left text-xs text-gray-500 border-b"><th class="py-1">Charge</th><th class="py-1 text-right">Qty</th><th class="py-1 text-right">Amount</th></tr></thead>
            <tbody>
              <tr *ngFor="let item of receiptInvoice.items" class="border-b border-gray-100">
                <td class="py-1">{{ item.description }}</td><td class="py-1 text-right">{{ item.quantity }}</td><td class="py-1 text-right font-mono">₹{{ item.amount }}</td>
              </tr>
            </tbody>
          </table>
          <div class="text-sm space-y-1 mb-4">
            <div class="flex justify-between"><span class="text-gray-500">Subtotal</span><span class="font-mono">₹{{ receiptInvoice.subtotal }}</span></div>
            <div *ngIf="receiptInvoice.discount > 0" class="flex justify-between"><span class="text-gray-500">Discount</span><span class="font-mono">−₹{{ receiptInvoice.discount }}</span></div>
            <div *ngIf="receiptInvoice.tax > 0" class="flex justify-between"><span class="text-gray-500">Tax</span><span class="font-mono">+₹{{ receiptInvoice.tax }}</span></div>
            <div class="flex justify-between font-bold text-base border-t pt-1"><span>Total</span><span class="font-mono">₹{{ receiptInvoice.total }}</span></div>
            <div *ngIf="receiptPayment" class="flex justify-between text-green-700 font-bold"><span>Paid ({{ receiptPayment.method }})</span><span class="font-mono">₹{{ receiptPayment.amount }}</span></div>
            <div class="flex justify-between text-gray-600"><span>Balance due</span><span class="font-mono">₹{{ receiptInvoice.balance?.due }}</span></div>
          </div>
          <div class="flex justify-end gap-2">
            <button type="button" (click)="showReceipt = false" data-dialog-initial class="px-4 py-2 text-sm text-gray-600 hover:bg-gray-100 rounded border">Close</button>
            <button type="button" (click)="printReceipt()" class="px-4 py-2 text-sm bg-blue-600 text-white rounded hover:bg-blue-700">Print</button>
          </div>
        </div>
      </div>
    </div>
  `,
  // Global so the rest of the page can be hidden, and only while a receipt is open.
  encapsulation: ViewEncapsulation.None,
  styles: [`
    @media print {
      body:has(.billing-receipt-print) * { visibility: hidden; }
      body:has(.billing-receipt-print) .billing-receipt-print,
      body:has(.billing-receipt-print) .billing-receipt-print * { visibility: visible; }
      .billing-receipt-print { position: fixed !important; inset: 0 !important; background: white !important; }
      .billing-receipt-print button { display: none !important; }
    }
  `]
})
export class BillingPanelComponent implements OnChanges {
  @Input() visitId: number | null = null;
  @Input() patientName = '';

  /** The visit's billing state; null until loaded. */
  visit: any = null;
  invoices: any[] = [];
  billingLoading = false;
  loadError = '';
  clinicName = '';
  consultationFee: number | null = null;
  newChargeItems: ChargeLine[] = [];
  payForm: { [invoiceId: number]: PayForm } = {};
  refundForm: { paymentId: number | null; amount: number | null; reason: string } = { paymentId: null, amount: null, reason: '' };
  voidReason: { [invoiceId: number]: string } = {};
  receiptPayment: any = null;
  receiptInvoice: any = null;
  receiptReprint = false;
  showReceipt = false;
  private shownVisitId: number | null = null;

  constructor(private dataService: DataService, private ngZone: NgZone,
    private dialogService: DialogService, private toastService: ToastService) { }

  ngOnChanges(): void {
    if (this.visitId === this.shownVisitId) return;
    // Nothing typed for one visit may be billed on another.
    this.shownVisitId = this.visitId;
    this.visit = null;
    this.invoices = [];
    this.newChargeItems = [];
    this.consultationFee = null;
    this.payForm = {};
    this.refundForm = { paymentId: null, amount: null, reason: '' };
    this.voidReason = {};
    this.showReceipt = false;
    this.receiptInvoice = null;
    this.receiptPayment = null;
    void this.load();
  }

  async load(): Promise<void> {
    const visitId = this.visitId;
    if (!visitId) return;
    this.billingLoading = true;
    this.loadError = '';
    try {
      const [rows, settings] = await Promise.all([
        this.dataService.invoke<any[]>('getBillingVisits', { visitId }),
        this.dataService.invoke<any>('getPublicSettings').catch(() => null)
      ]);
      this.ngZone.run(() => {
        if (visitId !== this.visitId) return;
        const visit = rows?.[0] || null;
        // A fee the desk has changed stays; an untouched one follows the visit.
        if (!this.visit || this.consultationFee === this.visit.suggested_fee) {
          this.consultationFee = visit?.suggested_fee ?? null;
        }
        this.visit = visit;
        this.invoices = visit?.invoices || [];
        for (const invoice of this.invoices) this.fillBalance(invoice);
        if (settings?.clinic_name) this.clinicName = settings.clinic_name;
        this.billingLoading = false;
      });
    } catch (e) {
      console.error(e);
      this.ngZone.run(() => {
        if (visitId !== this.visitId) return;
        this.billingLoading = false;
        this.loadError = 'Billing could not be loaded.';
      });
    }
  }

  /** The amount starts at what is owed, and follows it when the balance moves. */
  private fillBalance(invoice: any): void {
    const due = Number(invoice.balance?.due ?? 0);
    const form = this.payFormFor(invoice.id);
    if (form.due === due) return;
    form.due = due;
    form.amount = due > 0 ? due : null;
  }

  trackById(_: number, invoice: any): number { return invoice.id; }

  get showFee(): boolean {
    return !!this.visit && !this.visit.fee_charged && this.visit.suggested_fee > 0;
  }

  private get describedLines(): ChargeLine[] {
    return this.newChargeItems.filter((line) => line.description.trim());
  }

  get canCreate(): boolean {
    return this.describedLines.length > 0 || (this.showFee && Number(this.consultationFee) > 0);
  }

  get draftTotal(): number {
    const lines = this.describedLines.reduce((sum, line) => sum + (Number(line.quantity) || 1) * (Number(line.rate) || 0), 0);
    const fee = this.showFee ? Number(this.consultationFee) || 0 : 0;
    return Math.round((lines + fee) * 100) / 100;
  }

  addChargeLine(): void {
    this.newChargeItems.push({ description: '', quantity: 1, rate: null });
  }

  removeChargeLine(index: number): void {
    this.newChargeItems.splice(index, 1);
  }

  async createInvoice(): Promise<void> {
    if (!this.visitId || this.billingLoading || !this.canCreate) return;
    if (this.newChargeItems.some((l) => !l.description.trim() && Number(l.rate) > 0)) {
      await this.dialogService.open({
        title: 'Invoice not created',
        message: 'A charge line has a rate but no description. Describe it or remove it.',
        type: 'error'
      });
      return;
    }
    const items = this.describedLines
      .map((l) => ({ description: l.description.trim(), quantity: Number(l.quantity) || 1, rate: Number(l.rate) || 0 }));
    this.billingLoading = true;
    try {
      await this.dataService.invoke('createInvoice', {
        visitId: this.visitId,
        items,
        // What the screen shows is what is billed.
        consultationFee: this.showFee ? Number(this.consultationFee) || 0 : 0,
        discount: 0,
        tax: 0
      });
      this.ngZone.run(() => { this.newChargeItems = []; });
      this.toastService.success('Invoice created.', 'Billing');
    } catch (e) {
      await this.dialogService.open({
        title: 'Invoice failed',
        message: e instanceof Error ? e.message : 'Could not create the invoice.',
        type: 'error'
      });
    }
    await this.load();
  }

  payFormFor(invoiceId: number): PayForm {
    return this.payForm[invoiceId] ?? (this.payForm[invoiceId] = { amount: null, method: 'cash', reference: '' });
  }

  async recordPayment(invoice: any): Promise<void> {
    const form = this.payFormFor(invoice.id);
    if (form.amount == null || Number(form.amount) <= 0 || this.billingLoading) return;
    this.billingLoading = true;
    const of = `${Number(form.amount)}|${form.method}|${form.reference.trim()}`;
    if (form.key?.of !== of) form.key = { id: crypto.randomUUID(), of };
    let payment: any = null;
    try {
      payment = await this.dataService.invoke('recordPayment', {
        invoiceId: invoice.id,
        amount: Number(form.amount),
        method: form.method,
        reference: form.reference.trim(),
        clientKey: form.key.id,
        // Refused if someone else has taken money on it since.
        expectedDue: invoice.balance?.due
      });
      this.ngZone.run(() => { delete this.payForm[invoice.id]; });
      this.toastService.success(`Payment recorded (${payment.receipt_no}).`, 'Billing');
    } catch (e) {
      await this.dialogService.open({
        title: 'Payment failed',
        message: e instanceof Error ? e.message : 'Could not record the payment.',
        type: 'error'
      });
    }
    await this.load();
    if (!payment) return;
    // Offer the receipt at once; this first print is not a duplicate.
    const paid = this.invoices.find((i) => i.id === invoice.id);
    if (paid) this.ngZone.run(() => this.openReceipt(paid, payment, false));
  }

  async refundPayment(payment: any): Promise<void> {
    if (this.refundForm.paymentId !== payment.id) {
      this.refundForm = { paymentId: payment.id, amount: payment.amount, reason: '' };
      return;
    }
    if (!this.refundForm.reason.trim()) return;
    try {
      await this.dataService.invoke('refundPayment', {
        paymentId: payment.id,
        amount: this.refundForm.amount ?? undefined,
        reason: this.refundForm.reason.trim()
      });
      this.ngZone.run(() => {
        this.refundForm = { paymentId: null, amount: null, reason: '' };
      });
      this.toastService.success('Refund recorded.', 'Billing');
      await this.load();
    } catch (e) {
      await this.dialogService.open({
        title: 'Refund failed',
        message: e instanceof Error ? e.message : 'Could not record the refund.',
        type: 'error'
      });
    }
  }

  async voidInvoice(invoice: any): Promise<void> {
    const reason = (this.voidReason[invoice.id] || '').trim();
    if (!reason) return;
    const confirmed = await this.dialogService.open({
      title: `Void invoice ${invoice.number}?`,
      message: 'The invoice stays in history marked voided. Reverse or refund payments first.',
      type: 'confirm',
      confirmText: 'Void invoice',
      cancelText: 'Keep'
    });
    if (!confirmed) return;
    try {
      await this.dataService.invoke('voidInvoice', { invoiceId: invoice.id, reason });
      this.toastService.success('Invoice voided.', 'Billing');
      await this.load();
    } catch (e) {
      await this.dialogService.open({
        title: 'Void failed',
        message: e instanceof Error ? e.message : 'Could not void the invoice.',
        type: 'error'
      });
    }
  }

  lastPayment(invoice: any): any {
    return [...(invoice.payments || [])].reverse().find((p: any) => p.kind === 'payment') || null;
  }

  openReceipt(invoice: any, payment: any, reprint: boolean): void {
    this.receiptInvoice = invoice;
    this.receiptPayment = payment;
    this.receiptReprint = reprint;
    this.showReceipt = true;
  }

  printReceipt(): void {
    window.print();
  }

  /** Database times carry no zone and are UTC. */
  time(value: string | null | undefined): Date | null {
    if (!value) return null;
    return new Date(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);
  }

  isRefunding(invoice: any): boolean {
    return (invoice?.payments || []).some((p: any) => p.id === this.refundForm.paymentId);
  }

  refundingPayment(invoice: any): any {
    return (invoice?.payments || []).find((p: any) => p.id === this.refundForm.paymentId);
  }
}
