import { Component, NgZone, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { DataService } from '../services/api.service';
import { isSealedRecords } from '../services/sealed-mode';
import type { BillingPeriod, BillingView, PaidPlan, PlanOffer } from '../../../shared/billing';

const NAMES: Record<string, string> = { free: 'Free', starter: 'Starter', pro: 'Pro', legacy: 'Early access' };
const UNAVAILABLE: Record<NonNullable<PlanOffer['unavailable']>, Record<BillingPeriod, string>> = {
  too_early: { month: 'You can pay monthly in the last 7 days of your plan.', year: 'Renewal opens 60 days before your plan ends.' },
  already_covered: { month: 'Your current plan already covers this.', year: 'Your current plan already covers this.' },
  change_scheduled: { month: 'A plan change is already waiting.', year: 'A plan change is already waiting.' },
  credit_exceeds: { month: 'You have paid for more than a month of this costs. Choose yearly.', year: 'Contact NalamDesk to move to this plan.' }
};

/** IPC in the desktop app, otherwise the server method. */
async function billingCall<T>(data: DataService, name: string, serverMethod: string, ...args: unknown[]): Promise<T> {
  const bridge = (window as any).electron?.billing;
  if (!bridge) return data.invoke<T>(serverMethod, ...args);
  const result = await bridge[name](...args);
  if (!result?.ok) throw new Error(result?.error || 'Payments are not available.');
  return result.value as T;
}

/** Whether Settings shows the Plan tab: only a build with a billing service does. */
export async function billingAvailable(data: DataService): Promise<boolean> {
  try {
    return await billingCall<boolean>(data, 'available', 'billingAvailable') === true;
  } catch {
    // A LAN browser on the desktop app, or a server without it.
    return false;
  }
}

/** The clinic's NalamDesk Cloud plan, and paying for one (#403, #404). */
@Component({
  selector: 'app-plan',
  standalone: true,
  imports: [CommonModule],
  template: `
    <div class="bg-white p-4 md:p-6 rounded-lg shadow-sm border border-gray-200 mb-6" data-testid="cloud-plan">
      <h3 class="text-lg font-medium text-gray-800 mb-2">NalamDesk Cloud plan</h3>
      <p class="text-sm text-gray-500 mb-4">
        A plan pays for what NalamDesk's cloud does for your clinic, such as ABDM and cloud backup. NalamDesk on this
        computer needs no plan.
      </p>
      <p *ngIf="error" class="text-sm text-red-600 mb-3" role="alert">{{ error }}</p>
      <p *ngIf="!view && !error" class="text-sm text-gray-500">Loading…</p>
      <p *ngIf="view && !view.linked" class="text-sm text-gray-600" data-testid="plan-not-linked">
        Turn on cloud backup, and wait for NalamDesk to approve it, or pair this computer for ABDM. Then your plan shows here.
      </p>

      <ng-container *ngIf="details as d">
        <p *ngIf="d.testMode" class="alert alert-warning text-sm py-2 mb-3" data-testid="plan-test-mode">
          Test mode: no real money is taken.
        </p>
        <p *ngIf="!d.configured" class="text-sm text-gray-600 mb-3">Payments are not set up yet.</p>

        <div class="rounded-lg border border-gray-200 p-3 mb-4 text-sm" data-testid="plan-current">
          <p class="font-medium">{{ current }}</p>
          <p *ngIf="d.period" class="text-xs mt-1">Paid {{ d.period === 'month' ? 'monthly' : 'yearly' }}</p>
          <p *ngIf="d.paidUntil" class="text-xs mt-1">Paid until {{ d.paidUntil | date:'longDate' }}</p>
          <p *ngIf="d.next" class="text-xs mt-1">Changes to {{ name(d.next.plan) }} on {{ d.next.at | date:'longDate' }}.</p>
          <p *ngIf="!d.enforced" class="text-xs mt-1 text-gray-500">Plans are not enforced yet, so nothing is limited by one today.</p>
        </div>

        <div class="join mb-3" role="group" aria-label="How often to pay">
          <button type="button" class="btn btn-sm join-item" [class.btn-primary]="period === 'month'" [attr.aria-pressed]="period === 'month'"
                  (click)="period = 'month'" data-testid="plan-period-month">Monthly</button>
          <button type="button" class="btn btn-sm join-item" [class.btn-primary]="period === 'year'" [attr.aria-pressed]="period === 'year'"
                  (click)="period = 'year'" data-testid="plan-period-year">Yearly, about 2 months free</button>
        </div>

        <div class="grid grid-cols-1 md:grid-cols-2 gap-3 mb-3">
          <div *ngFor="let offer of offers" class="rounded-lg border border-gray-200 p-4" [attr.data-testid]="'plan-offer-' + offer.plan">
            <p class="font-bold text-gray-800">{{ name(offer.plan) }}</p>
            <p class="text-sm mb-2">{{ rupees(offer.price) }} a {{ offer.period }}</p>
            <ul class="text-xs text-gray-600 mb-3 space-y-1">
              <li>{{ offer.quotas.abdmCallsPerDay.toLocaleString('en-IN') }} ABDM calls a day</li>
              <li>{{ gib(offer.quotas.backupStoredBytes) }} GB of cloud backup</li>
              <li>{{ offer.quotas.backupUploadsPerDay }} backup uploads a day</li>
            </ul>
            <p *ngIf="offer.unavailable" class="text-xs text-gray-500">{{ reason(offer) }}</p>
            <button *ngIf="!offer.unavailable" type="button" class="btn btn-primary btn-sm"
                    [disabled]="busy || !d.configured" (click)="buy(offer.plan)" [attr.data-testid]="'plan-buy-' + offer.plan">
              {{ action(offer) }}
            </button>
          </div>
        </div>
        <p class="text-xs text-gray-500 mb-3">One payment for one {{ period }}. Nothing renews or is charged by itself.
          Payments are <a class="link" href="https://nalamdesk.com/refunds/" target="_blank" rel="noopener noreferrer"
            (click)="open($event, 'https://nalamdesk.com/refunds/')">not refunded</a>.</p>

        <div *ngIf="payUrl || d.pending" class="rounded-lg border border-blue-200 bg-blue-50 p-3 mb-3 text-sm" data-testid="plan-pay">
          <div *ngIf="failed" class="mb-2" role="alert" data-testid="plan-pay-failed">
            <p class="text-red-700">Your try to pay {{ rupees(d.pending!.amount) }} for {{ name(d.pending!.plan) }} on {{ failed.at | date:'short' }} did not go through. {{ failed.reason }}</p>
            <p class="text-xs text-gray-600">If money left your account, check again later before you pay twice.</p>
          </div>
          <p class="mb-2">{{ failed ? 'Try again on the payment page' : 'Finish the payment in your browser' }}, then check again here.</p>
          <a class="link link-primary mr-3" [href]="payUrl || d.pending!.url" target="_blank" rel="noopener noreferrer"
             (click)="open($event, payUrl || d.pending!.url)">Open the payment page</a>
          <button type="button" class="btn btn-outline btn-xs" [disabled]="busy" (click)="refresh()">Check the payment</button>
        </div>

        <div *ngIf="d.payments.length" class="text-sm">
          <h4 class="font-medium text-gray-700 mb-1">Payments</h4>
          <ul class="text-xs text-gray-600 space-y-1">
            <li *ngFor="let payment of d.payments">
              {{ payment.at | date:'mediumDate' }}: {{ name(payment.plan) }} for a {{ payment.period }}, {{ rupees(payment.amount) }} ({{ payment.paymentId }})
              <span *ngIf="payment.needsReview" class="text-amber-700">NalamDesk is checking this payment.</span>
            </li>
          </ul>
        </div>
      </ng-container>
    </div>
  `
})
export class PlanComponent implements OnInit {
  view: BillingView | null = null;
  /** What the two offers show: monthly or yearly prices. */
  period: BillingPeriod = 'year';
  payUrl = '';
  error = '';
  busy = false;

  constructor(private readonly data: DataService, private readonly ngZone: NgZone) { }

  async ngOnInit(): Promise<void> {
    if (isSealedRecords()) return;
    await this.refresh();
  }

  get details() {
    return this.view?.linked ? this.view : null;
  }

  get offers(): PlanOffer[] {
    return this.details?.offers.filter((offer) => offer.period === this.period) ?? [];
  }

  get current(): string {
    const plan = this.details?.plan;
    return plan ? `You are on the ${NAMES[plan]} plan.` : 'No plan yet.';
  }

  /** The last failed try, unless the screen has since moved to another link. */
  get failed() {
    const pending = this.details?.pending;
    return pending?.failed && (!this.payUrl || this.payUrl === pending.url) ? pending.failed : null;
  }

  name(plan: string): string {
    return NAMES[plan] ?? plan;
  }

  rupees(paise: number): string {
    return `₹${(paise / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
  }

  gib(bytes: number): number {
    return Math.round(bytes / 1024 ** 3);
  }

  reason(offer: PlanOffer): string {
    return UNAVAILABLE[offer.unavailable!][offer.period];
  }

  action(offer: PlanOffer): string {
    const price = this.rupees(offer.amount!);
    if (offer.kind === 'renewal') return `Renew for ${price}`;
    if (offer.kind === 'upgrade') return `Upgrade for ${price}`;
    if (offer.kind === 'downgrade') return `Move to ${this.name(offer.plan)} when your plan ends, for ${price}`;
    return `Buy for ${price}`;
  }

  async buy(plan: PaidPlan): Promise<void> {
    await this.act(async () => {
      const checkout = await billingCall<{ url: string }>(this.data, 'checkout', 'billingCheckout', { plan, period: this.period });
      this.ngZone.run(() => { this.payUrl = checkout.url; });
      // The desktop app can open the browser itself; a web page needs the link to be clicked.
      await (window as any).electron?.utils?.openExternal(checkout.url);
    });
  }

  /** In the desktop app the page opens in the clinic's own browser, not inside the app. */
  open(event: Event, url: string): void {
    const utils = (window as any).electron?.utils;
    if (!utils) return;
    event.preventDefault();
    void utils.openExternal(url);
  }

  async refresh(): Promise<void> {
    await this.act(async () => {
      const view = await billingCall<BillingView>(this.data, 'status', 'billingStatus');
      this.ngZone.run(() => {
        this.view = view;
        // Open on the way the clinic pays today.
        if (view.linked && view.period) this.period = view.period;
        // A paid or lapsed link is no longer offered.
        if (view.linked && !view.pending) this.payUrl = '';
      });
    });
  }

  private async act(work: () => Promise<void>): Promise<void> {
    this.busy = true;
    this.error = '';
    try {
      await work();
    } catch (error) {
      this.ngZone.run(() => { this.error = error instanceof Error ? error.message : 'Payments are not available.'; });
    } finally {
      this.ngZone.run(() => { this.busy = false; });
    }
  }
}
