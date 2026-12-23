/** Database times carry no zone and are UTC. */
export function dbTime(value: string | null | undefined): Date | null {
  if (!value) return null;
  return new Date(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);
}

/** Today (or another moment) as the clinic's own calendar day, YYYY-MM-DD. */
export function localDay(at: Date = new Date()): string {
  return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`;
}

export type BillingState = 'noinvoice' | 'unpaid' | 'part' | 'paid' | 'refunded' | 'nofee' | 'error';

export interface BillingSummary {
  state: BillingState;
  /** Totals of the invoices that are not voided. */
  billed: number;
  paid: number;
  /** What the desk still has to take; the suggested fee when nothing is billed yet. */
  toPay: number;
  toCollect: boolean;
}

/** Where one visit from `getBillingVisits` stands. */
export function billingSummary(visit: any): BillingSummary {
  const active = (visit?.invoices || []).filter((invoice: any) => invoice.status !== 'voided');
  const cents = (n: number) => Math.round(n * 100) / 100;
  const sum = (pick: (invoice: any) => unknown) => cents(active.reduce((total: number, i: any) => total + Number(pick(i) || 0), 0));
  const billed = sum((i) => i.total);
  const paid = sum((i) => i.balance?.paid);
  const owing = active.filter((i: any) => Number(i.balance?.due || 0) > 0);
  const due = cents(owing.reduce((total: number, i: any) => total + Number(i.balance.due), 0));
  const of = (state: BillingState, toPay = 0): BillingSummary =>
    ({ state, billed, paid, toPay, toCollect: state === 'noinvoice' || state === 'unpaid' || state === 'part' });

  if (visit?.entered_in_error) return of('error', due);
  if (active.length === 0) {
    const fee = Number(visit?.suggested_fee || 0);
    return !visit?.fee_charged && fee > 0 ? of('noinvoice', fee) : of('nofee');
  }
  if (owing.length === 0) return of('paid');
  // Money given back on purpose is not something to chase; it can still be taken again.
  const refunded = (i: any) => i.status === 'refunded' || (i.payments || []).some((p: any) => p.kind === 'reversal');
  if (owing.every(refunded)) return of('refunded', due);
  return of(paid > 0 ? 'part' : 'unpaid', due);
}

export const STATE_LABELS: Record<BillingState, string> = {
  noinvoice: 'No invoice yet',
  unpaid: 'Unpaid',
  part: 'Part paid',
  paid: 'Paid',
  refunded: 'Refunded',
  nofee: 'No fee set',
  error: 'Entered in error'
};

export const STATE_CLASSES: Record<BillingState, string> = {
  noinvoice: 'bg-gray-100 text-gray-700',
  unpaid: 'bg-blue-100 text-blue-700',
  part: 'bg-amber-100 text-amber-800',
  paid: 'bg-green-100 text-green-700',
  refunded: 'bg-red-100 text-red-700',
  nofee: 'bg-gray-100 text-gray-700',
  error: 'bg-gray-200 text-gray-600'
};

export function rupees(amount: unknown): string {
  return `₹${Number(amount || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
}
