import { Component, ElementRef, EventEmitter, Input, NgZone, OnChanges, OnDestroy, OnInit, Optional, Output, ViewEncapsulation } from '@angular/core';
import { CommonModule } from '@angular/common';
import { DialogDirective } from '../../directives/dialog.directive';
import { DataService } from '../../../services/api.service';
import { dbTime } from './billing-state';

/** A name to save the receipt under: kind, number, patient and day. */
export function receiptFileName(invoice: any, payment: any, patientName: string, when: Date | string | null): string {
  const day = when ? new Date(when) : new Date();
  const two = (n: number) => String(n).padStart(2, '0');
  return [
    payment?.kind === 'reversal' ? 'Refund' : 'Receipt',
    payment?.receipt_no || invoice?.number,
    patientName,
    Number.isNaN(day.getTime()) ? '' : `${day.getFullYear()}-${two(day.getMonth() + 1)}-${two(day.getDate())}`
  ]
    // What file systems refuse becomes a dash; letters of any script stay.
    .map((part) => String(part ?? '').replace(/[\\/:*?"<>|.\s]+/g, '-').replace(/^-+|-+$/g, ''))
    .filter(Boolean)
    .join('_');
}

/** The printable receipt for one payment or refund on an invoice: one A4 page. */
@Component({
  selector: 'app-payment-receipt',
  standalone: true,
  imports: [CommonModule, DialogDirective],
  template: `
    <div appDialog (appDialogClose)="closed.emit()" class="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4 billing-receipt-print">
      <div class="receipt-card bg-white text-gray-900 rounded-lg shadow-xl w-full max-w-xl max-h-[90vh] overflow-y-auto">
        <div class="receipt-sheet p-6 sm:p-8 relative text-sm">
          <div *ngIf="reprint" class="absolute inset-0 flex items-center justify-center pointer-events-none overflow-hidden">
            <span class="receipt-watermark text-5xl sm:text-6xl font-black text-gray-200 rotate-[-20deg] tracking-widest">DUPLICATE</span>
          </div>
          <div class="relative">
            <header class="text-center border-b-2 border-gray-800 pb-3">
              <h2 class="text-xl font-bold">{{ clinicName || settings?.clinic_name || 'Clinic' }}</h2>
              <p *ngIf="settings?.clinic_address" class="text-xs text-gray-600 whitespace-pre-line">{{ settings.clinic_address }}</p>
              <p *ngIf="settings?.clinic_phone" class="text-xs text-gray-600">Phone: {{ settings.clinic_phone }}</p>
            </header>
            <h3 class="text-center text-sm font-bold uppercase tracking-wide my-3">{{ payment?.kind === 'reversal' ? 'Refund receipt' : 'Payment receipt' }}{{ reprint ? ' (reprint)' : '' }}</h3>
            <dl class="grid grid-cols-[auto_1fr] sm:grid-cols-[auto_1fr_auto_1fr] gap-x-4 gap-y-1 mb-4">
              <dt class="text-gray-500">Receipt no.</dt><dd class="font-mono font-bold">{{ payment?.receipt_no || '—' }}</dd>
              <dt class="text-gray-500">Date</dt><dd>{{ time(payment?.created_at || invoice.created_at) | date:'d MMM y, h:mm a' }}</dd>
              <dt class="text-gray-500">Patient</dt><dd class="font-medium">{{ patientName }}</dd>
              <dt class="text-gray-500">Invoice no.</dt><dd class="font-mono">{{ invoice.number }}</dd>
            </dl>
            <table class="w-full mb-3 border-collapse">
              <thead>
                <tr class="text-left text-xs uppercase text-gray-600 border-y border-gray-800">
                  <th class="py-1.5 w-8">#</th><th class="py-1.5">Charge</th><th class="py-1.5 text-right">Qty</th><th class="py-1.5 text-right">Amount</th>
                </tr>
              </thead>
              <tbody>
                <tr *ngFor="let item of invoice.items; let i = index" class="border-b border-gray-200">
                  <td class="py-1.5 align-top">{{ i + 1 }}</td><td class="py-1.5">{{ item.description }}</td>
                  <td class="py-1.5 text-right align-top">{{ item.quantity }}</td><td class="py-1.5 text-right align-top font-mono">₹{{ item.amount }}</td>
                </tr>
              </tbody>
            </table>
            <div class="ml-auto w-full sm:w-72 space-y-1">
              <div class="flex justify-between"><span class="text-gray-500">Subtotal</span><span class="font-mono">₹{{ invoice.subtotal }}</span></div>
              <div *ngIf="invoice.discount > 0" class="flex justify-between"><span class="text-gray-500">Discount</span><span class="font-mono">−₹{{ invoice.discount }}</span></div>
              <div *ngIf="invoice.tax > 0" class="flex justify-between"><span class="text-gray-500">Tax</span><span class="font-mono">+₹{{ invoice.tax }}</span></div>
              <div class="flex justify-between font-bold text-base border-t border-gray-800 pt-1"><span>Total</span><span class="font-mono">₹{{ invoice.total }}</span></div>
              <div *ngIf="payment" class="flex justify-between font-bold"><span>{{ payment.kind === 'reversal' ? 'Refunded' : 'Paid' }} ({{ payment.method }})</span><span class="font-mono">₹{{ payment.amount }}</span></div>
              <div class="flex justify-between text-gray-600"><span>Balance due</span><span class="font-mono">₹{{ invoice.balance?.due }}</span></div>
            </div>
            <footer class="receipt-foot flex justify-between items-end gap-4 mt-12 text-xs text-gray-500">
              <span>This is a computer-generated receipt.</span>
              <span class="border-t border-gray-400 pt-1 px-6 whitespace-nowrap">Authorised signature</span>
            </footer>
          </div>
          <p *ngIf="settings && !(clinicName || settings.clinic_name)" class="receipt-actions relative mt-6 text-xs text-amber-800">
            No clinic name yet. An administrator can add it in Settings &gt; General.
          </p>
          <div class="receipt-actions relative flex justify-end gap-2 mt-6">
            <button type="button" (click)="closed.emit()" data-dialog-initial class="px-4 py-2 text-sm text-gray-600 hover:bg-gray-100 rounded border">Close</button>
            <button type="button" (click)="print()" class="px-4 py-2 text-sm bg-blue-600 text-white rounded hover:bg-blue-700">Print</button>
          </div>
        </div>
      </div>
    </div>
  `,
  // Global so the rest of the page can be taken out of the printout. The
  // receipt sits directly under <body> while open, so nothing else is around it.
  encapsulation: ViewEncapsulation.None,
  styles: [`
    @page receipt { size: A4; margin: 15mm; }
    @media print {
      body:has(> app-payment-receipt) > *:not(app-payment-receipt) { display: none !important; }
      html:has(.billing-receipt-print), body:has(.billing-receipt-print) {
        height: auto !important; min-height: 0 !important; overflow: visible !important; background: white !important;
      }
      .billing-receipt-print { position: static !important; display: block !important; padding: 0 !important; background: white !important; page: receipt; }
      .billing-receipt-print .receipt-card {
        width: 100% !important; max-width: none !important; max-height: none !important; overflow: visible !important;
        box-shadow: none !important; border-radius: 0 !important; background: white !important; color: #111827 !important;
      }
      .billing-receipt-print .receipt-sheet { padding: 0 !important; font-size: 11pt; }
      .billing-receipt-print .receipt-watermark { color: rgba(17, 24, 39, 0.1) !important; }
      .billing-receipt-print .receipt-actions { display: none !important; }
      .billing-receipt-print tr, .billing-receipt-print .receipt-foot { break-inside: avoid; }
    }
  `]
})
export class PaymentReceiptComponent implements OnInit, OnChanges, OnDestroy {
  @Input() invoice: any = null;
  @Input() payment: any = null;
  @Input() reprint = false;
  @Input() patientName = '';
  @Input() clinicName = '';
  @Output() closed = new EventEmitter<void>();

  readonly time = dbTime;
  settings: any = null;
  private pageTitle: string | null = null;
  private fileName = '';

  constructor(
    private host: ElementRef<HTMLElement>,
    private ngZone: NgZone,
    @Optional() private data?: DataService
  ) { }

  ngOnInit(): void {
    document.body.appendChild(this.host.nativeElement);
    // The address and phone are a nicety: the receipt prints without them.
    void Promise.resolve(this.data?.invoke<any>('getPublicSettings'))
      .then((settings) => this.ngZone.run(() => { this.settings = settings ?? null; }))
      .catch(() => undefined);
  }

  /** Browsers and Electron name a saved PDF after the page's title. */
  ngOnChanges(): void {
    this.pageTitle ??= document.title;
    const when = this.payment?.created_at || this.invoice?.created_at;
    document.title = this.fileName = receiptFileName(this.invoice, this.payment, this.patientName, when ? this.time(when) : null);
  }

  ngOnDestroy(): void {
    if (this.pageTitle !== null && document.title === this.fileName) document.title = this.pageTitle;
    this.host.nativeElement.remove();
  }

  print(): void {
    window.print();
  }
}
