import { Component, ElementRef, EventEmitter, HostListener, Input, OnDestroy, Output, ViewChild, ViewEncapsulation } from '@angular/core';
import { CommonModule } from '@angular/common';
import { DialogDirective } from '../../directives/dialog.directive';
import { documentName, fileDate, finishPrint, preparePrint } from '../../print/print';
import { rupeesInWords } from './amount-in-words';
import { dbTime } from './billing-state';

const METHODS: Record<string, string> = { cash: 'Cash', upi: 'UPI', card: 'Card' };

/** The receipt for one payment or refund on an invoice: an A4 sheet, shown as it prints. */
@Component({
  selector: 'app-payment-receipt',
  standalone: true,
  imports: [CommonModule, DialogDirective],
  template: `
    <div appDialog (appDialogClose)="closed.emit()" class="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4 max-md:p-2 billing-receipt-print">
      <div class="bg-white rounded-lg shadow-xl w-full max-w-3xl max-h-[92vh] flex flex-col">
        <div class="flex items-center justify-between gap-3 border-b px-4 py-3">
          <p *ngIf="clinic; else unnamed" class="text-sm font-semibold text-gray-700">{{ title }}</p>
          <ng-template #unnamed><p class="text-sm text-amber-800">Add your clinic's name in Settings &gt; General, so it prints on receipts.</p></ng-template>
          <div class="flex gap-2 shrink-0">
            <button type="button" (click)="closed.emit()" data-dialog-initial class="px-4 py-2 text-sm text-gray-600 hover:bg-gray-100 rounded border max-md:min-h-11">Close</button>
            <button type="button" (click)="print()" class="px-4 py-2 text-sm bg-blue-600 text-white rounded hover:bg-blue-700 max-md:min-h-11">Print</button>
          </div>
        </div>
        <div class="overflow-auto p-6 max-md:p-3">
          <div #sheet class="rcpt">
            <header class="rcpt-head">
              <div>
                <h1 *ngIf="clinic">{{ clinic }}</h1>
                <p *ngIf="visit?.clinic_address">{{ visit.clinic_address }}</p>
                <p *ngIf="visit?.clinic_phone">Phone: {{ visit.clinic_phone }}</p>
              </div>
              <div class="rcpt-right">
                <h2>{{ title }}</h2>
                <p *ngIf="reprint" class="rcpt-copy">DUPLICATE COPY</p>
              </div>
            </header>

            <section class="rcpt-meta">
              <dl>
                <dt>Patient</dt><dd><strong>{{ patientName }}</strong></dd>
                <ng-container *ngIf="visit?.mrn"><dt>Patient ID</dt><dd>{{ visit.mrn }}</dd></ng-container>
                <ng-container *ngIf="ageSex"><dt>Age / sex</dt><dd>{{ ageSex }}</dd></ng-container>
                <ng-container *ngIf="visit?.mobile"><dt>Mobile</dt><dd>{{ visit.mobile }}</dd></ng-container>
                <ng-container *ngIf="visit?.doctor_name"><dt>Doctor</dt><dd>{{ visit.doctor_name }}<span *ngIf="visit.doctor_registration"> (Reg. {{ visit.doctor_registration }})</span></dd></ng-container>
              </dl>
              <dl>
                <dt>Receipt no.</dt><dd><strong>{{ payment?.receipt_no || '—' }}</strong></dd>
                <dt>Date</dt><dd>{{ paidAt | date:'d MMM y, h:mm a' }}</dd>
                <dt>Invoice no.</dt><dd>{{ invoice.number }}</dd>
                <ng-container *ngIf="visit?.date"><dt>Visit date</dt><dd>{{ time(visit.date) | date:'d MMM y' }}</dd></ng-container>
              </dl>
            </section>

            <table class="rcpt-items">
              <thead><tr><th class="rcpt-no">#</th><th>Description</th><th class="rcpt-right">Qty</th><th class="rcpt-right">Rate</th><th class="rcpt-right">Amount</th></tr></thead>
              <tbody>
                <tr *ngFor="let item of invoice.items; let i = index">
                  <td class="rcpt-no">{{ i + 1 }}</td>
                  <td>{{ item.description }}</td>
                  <td class="rcpt-right">{{ item.quantity }}</td>
                  <td class="rcpt-right">{{ money(item.rate ?? item.amount / (item.quantity || 1)) }}</td>
                  <td class="rcpt-right">{{ money(item.amount) }}</td>
                </tr>
              </tbody>
            </table>

            <section class="rcpt-totals">
              <div><span>Subtotal</span><span>{{ money(invoice.subtotal) }}</span></div>
              <div *ngIf="invoice.discount > 0"><span>Discount</span><span>−{{ money(invoice.discount) }}</span></div>
              <div *ngIf="invoice.tax > 0"><span>Tax</span><span>+{{ money(invoice.tax) }}</span></div>
              <div class="rcpt-total"><span>Total</span><span>{{ money(invoice.total) }}</span></div>
              <div *ngIf="payment" class="rcpt-paid"><span>{{ refund ? 'Amount refunded' : 'Amount received' }}</span><span>{{ money(payment.amount) }}</span></div>
              <div><span>Balance due</span><span>{{ money(invoice.balance?.due) }}</span></div>
            </section>

            <section *ngIf="payment" class="rcpt-words">
              <p><strong>{{ inWords }}</strong></p>
              <p>{{ refund ? 'Refunded by' : 'Paid by' }} {{ method }}<span *ngIf="payment.reference">, reference {{ payment.reference }}</span></p>
              <p *ngIf="refund && payment.reason">Reason: {{ payment.reason }}</p>
            </section>

            <footer class="rcpt-foot">
              <p>This is a computer generated receipt.</p>
              <div class="rcpt-sign"><p *ngIf="clinic">For {{ clinic }}</p><p>Authorised signatory</p></div>
            </footer>
          </div>
        </div>
      </div>
    </div>
  `,
  // Global: the sheet is copied out of this component to be printed.
  encapsulation: ViewEncapsulation.None,
  styles: [`
    .rcpt { color: #111827; background: #fff; font-size: 13px; line-height: 1.5; min-width: 30rem; }
    .rcpt h1 { font-size: 22px; font-weight: 700; line-height: 1.25; margin: 0; }
    .rcpt h2 { font-size: 16px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.06em; margin: 0; }
    .rcpt p { margin: 0; }
    .rcpt-head { display: flex; justify-content: space-between; gap: 24px; padding-bottom: 12px; border-bottom: 2px solid #111827; }
    .rcpt-right { text-align: right; }
    .rcpt-copy { display: inline-block; margin-top: 4px !important; padding: 0 8px; border: 1px solid #111827; font-size: 11px; font-weight: 700; letter-spacing: 0.1em; }
    .rcpt-meta { display: flex; justify-content: space-between; gap: 32px; padding: 14px 0; }
    .rcpt-meta dl { display: grid; grid-template-columns: auto 1fr; column-gap: 14px; row-gap: 2px; margin: 0; align-content: start; }
    .rcpt-meta dt { color: #4b5563; }
    .rcpt-meta dd { margin: 0; overflow-wrap: anywhere; }
    .rcpt-items { width: 100%; border-collapse: collapse; }
    .rcpt-items th { border-top: 1px solid #111827; border-bottom: 1px solid #111827; padding: 6px 8px; text-align: left; font-weight: 600; }
    .rcpt-items th.rcpt-right { text-align: right; }
    .rcpt-items td { border-bottom: 1px solid #d1d5db; padding: 6px 8px; vertical-align: top; white-space: nowrap; }
    .rcpt-items td:nth-child(2) { width: 100%; white-space: normal; }
    .rcpt-items tr { break-inside: avoid; }
    .rcpt-no { width: 2.5rem; }
    .rcpt-totals { margin-left: auto; width: 20rem; max-width: 100%; padding-top: 8px; break-inside: avoid; }
    .rcpt-totals div { display: flex; justify-content: space-between; gap: 16px; padding: 2px 8px; }
    .rcpt-total { border-top: 1px solid #111827; font-size: 15px; font-weight: 700; }
    .rcpt-paid { font-weight: 700; }
    .rcpt-words { margin-top: 14px; padding-top: 10px; border-top: 1px solid #d1d5db; break-inside: avoid; }
    .rcpt-foot { display: flex; justify-content: space-between; align-items: flex-end; gap: 24px; margin-top: 56px; color: #4b5563; font-size: 11px; break-inside: avoid; }
    .rcpt-sign { min-width: 14rem; text-align: right; color: #111827; font-size: 13px; }
    .rcpt-sign p:last-child { margin-top: 36px; border-top: 1px solid #111827; padding-top: 4px; }
    @media print {
      .print-root .rcpt { min-width: 0; }
    }
  `]
})
export class PaymentReceiptComponent implements OnDestroy {
  @Input() invoice: any = null;
  @Input() payment: any = null;
  @Input() reprint = false;
  @Input() patientName = '';
  @Input() clinicName = '';
  /** The billed visit: who was seen, by whom, and at which clinic. */
  @Input() visit: any = null;
  @Output() closed = new EventEmitter<void>();
  @ViewChild('sheet') sheet?: ElementRef<HTMLElement>;

  readonly time = dbTime;

  get refund(): boolean {
    return this.payment?.kind === 'reversal';
  }

  get title(): string {
    return this.refund ? 'Refund receipt' : 'Payment receipt';
  }

  get clinic(): string {
    return this.visit?.clinic_name || this.clinicName;
  }

  get paidAt(): any {
    return dbTime(this.payment?.created_at || this.invoice?.created_at);
  }

  get ageSex(): string {
    return [this.visit?.age, this.visit?.gender].filter((value) => value != null && value !== '').join(' / ');
  }

  get method(): string {
    return METHODS[this.payment?.method] ?? this.payment?.method ?? '';
  }

  get inWords(): string {
    return rupeesInWords(this.payment?.amount);
  }

  get fileName(): string {
    return documentName(this.refund ? 'Refund-receipt' : 'Receipt', this.payment?.receipt_no || this.invoice?.number,
      this.patientName, fileDate(this.paidAt));
  }

  money(value: unknown): string {
    return '₹' + (Number(value) || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  /** Also for the browser's own Print command, not only the button. */
  @HostListener('window:beforeprint')
  prepare(): void {
    preparePrint(this.fileName, this.sheet?.nativeElement);
  }

  print(): void {
    this.prepare();
    window.print();
  }

  ngOnDestroy(): void {
    finishPrint();
  }
}
