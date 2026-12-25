// Metadata only: cloud IDs, order and payment IDs and a code. Never a name,
// a phone number, an email address, a signature or a payload.
export interface BillingLogEntry {
    route: 'checkout' | 'plan' | 'webhook';
    status: number;
    code?: string;
    member?: string;
    orderId?: string;
    paymentId?: string;
}

export type BillingLogger = (entry: BillingLogEntry) => void;

export const stdoutLogger: BillingLogger = (entry) => {
    process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
};
