import { Component, EventEmitter, Input, Output, ViewEncapsulation } from '@angular/core';
import { CommonModule } from '@angular/common';
import { DialogDirective } from '../../directives/dialog.directive';
import { dbTime } from './billing-state';

/** The printable receipt for one payment or refund on an invoice. */
@Component({
  selector: 'app-payment-receipt',
  standalone: true,
  imports: [CommonModule, DialogDirective],
  template: `
    <div appDialog (appDialogClose)="closed.emit()" class="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4 billing-receipt-print">
      <div class="bg-white rounded-lg shadow-xl w-full max-w-md max-h-[90vh] overflow-y-auto">
        <div class="p-8 relative">
          <div *ngIf="reprint" class="absolute inset-0 flex items-center justify-center pointer-events-none">
            <span class="text-6xl font-black text-gray-200 rotate-[-20deg] tracking-widest">DUPLICATE</span>
          </div>
          <div class="text-center border-b pb-4 mb-4">
            <h2 class="text-xl font-bold text-gray-900">{{ clinicName || 'Clinic' }}</h2>
            <p class="text-xs text-gray-500">{{ payment?.kind === 'reversal' ? 'Refund receipt' : 'Payment receipt' }}{{ reprint ? ' (reprint)' : '' }}</p>
          </div>
          <div class="text-sm space-y-1 mb-4">
            <div class="flex justify-between"><span class="text-gray-500">Invoice</span><span class="font-mono font-bold">{{ invoice.number }}</span></div>
            <div class="flex justify-between"><span class="text-gray-500">Receipt</span><span class="font-mono font-bold">{{ payment?.receipt_no || '—' }}</span></div>
            <div class="flex justify-between"><span class="text-gray-500">Patient</span><span class="font-medium">{{ patientName }}</span></div>
            <div class="flex justify-between"><span class="text-gray-500">Date</span><span>{{ time(payment?.created_at || invoice.created_at) | date:'medium' }}</span></div>
          </div>
          <table class="w-full text-sm mb-4">
            <thead><tr class="text-left text-xs text-gray-500 border-b"><th class="py-1">Charge</th><th class="py-1 text-right">Qty</th><th class="py-1 text-right">Amount</th></tr></thead>
            <tbody>
              <tr *ngFor="let item of invoice.items" class="border-b border-gray-100">
                <td class="py-1">{{ item.description }}</td><td class="py-1 text-right">{{ item.quantity }}</td><td class="py-1 text-right font-mono">₹{{ item.amount }}</td>
              </tr>
            </tbody>
          </table>
          <div class="text-sm space-y-1 mb-4">
            <div class="flex justify-between"><span class="text-gray-500">Subtotal</span><span class="font-mono">₹{{ invoice.subtotal }}</span></div>
            <div *ngIf="invoice.discount > 0" class="flex justify-between"><span class="text-gray-500">Discount</span><span class="font-mono">−₹{{ invoice.discount }}</span></div>
            <div *ngIf="invoice.tax > 0" class="flex justify-between"><span class="text-gray-500">Tax</span><span class="font-mono">+₹{{ invoice.tax }}</span></div>
            <div class="flex justify-between font-bold text-base border-t pt-1"><span>Total</span><span class="font-mono">₹{{ invoice.total }}</span></div>
            <div *ngIf="payment" class="flex justify-between font-bold" [ngClass]="payment.kind === 'reversal' ? 'text-red-700' : 'text-green-700'"><span>{{ payment.kind === 'reversal' ? 'Refunded' : 'Paid' }} ({{ payment.method }})</span><span class="font-mono">₹{{ payment.amount }}</span></div>
            <div class="flex justify-between text-gray-600"><span>Balance due</span><span class="font-mono">₹{{ invoice.balance?.due }}</span></div>
          </div>
          <div class="flex justify-end gap-2">
            <button type="button" (click)="closed.emit()" data-dialog-initial class="px-4 py-2 text-sm text-gray-600 hover:bg-gray-100 rounded border">Close</button>
            <button type="button" (click)="print()" class="px-4 py-2 text-sm bg-blue-600 text-white rounded hover:bg-blue-700">Print</button>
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
export class PaymentReceiptComponent {
  @Input() invoice: any = null;
  @Input() payment: any = null;
  @Input() reprint = false;
  @Input() patientName = '';
  @Input() clinicName = '';
  @Output() closed = new EventEmitter<void>();

  readonly time = dbTime;

  print(): void {
    window.print();
  }
}
