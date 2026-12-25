import { changed, endsAt, isPlanId, PLANS, quotasFor, type Account, type Member, type PlanStore, type Subscription } from '@nalamdesk/cloud-shared';

export const USAGE = `Usage: npm run plans -- <command> [--stage sandbox|production]
  show <relay|backup> <id>
  set  <relay|backup> <id> <${Object.keys(PLANS).join('|')}> --by <your name>
       [--until YYYY-MM-DD]  ends on that day
       [--from YYYY-MM-DD]   changes on that day, keeping today's plan until then
  link <account-id> <relay|backup> <id> --by <your name>
The id is the clinic ID for relay (cln_...) and the backup ID for backup.`;

/** Midnight IST at the start of the day. */
function day(value: string): number {
    const ms = /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(`${value}T00:00:00+05:30`) : NaN;
    if (!Number.isFinite(ms)) throw new Error(`"${value}" is not a date (YYYY-MM-DD).`);
    return ms;
}

function member(kind: string | undefined, id: string | undefined): Member {
    if ((kind === 'relay' && /^cln_[0-9a-f]{20}$/.test(id ?? '')) || (kind === 'backup' && /^[0-9a-f]{32}$/.test(id ?? ''))) {
        return { kind, id: id! };
    }
    throw new Error(USAGE);
}

/** Runs one staff command against the accounts table and returns what to print. */
export async function planCommand(args: string[], store: PlanStore, nowMs: number = Date.now()): Promise<string> {
    const words: string[] = [];
    const flags = new Map<string, string[]>();
    for (let i = 0; i < args.length; i++) {
        const arg = args[i]!;
        if (!arg.startsWith('--')) { words.push(arg); continue; }
        const value = args[++i];
        if (value === undefined || value.startsWith('--')) throw new Error(USAGE);
        flags.set(arg.slice(2), [...(flags.get(arg.slice(2)) ?? []), value]);
    }
    const flag = (name: string) => flags.get(name)?.[0];
    const by = () => {
        const name = flag('by')?.trim();
        if (!name) throw new Error('Say who is making the change with --by <your name>.');
        return name;
    };
    const describe = (account: Account | null) => {
        const lines = account
            ? [`Account ${account.accountId}: ${account.plan} (${account.status}, ${account.source})`,
                ...(account.periodEnd ? [`Ends ${new Date(account.periodEnd).toISOString()}`] : []),
                ...(account.next ? [`Changes to ${account.next.plan} on ${new Date(account.next.at).toISOString()}`] : []),
                `Covers ${account.members.map((m) => `${m.kind} ${m.id}`).join(', ')}`]
            : ['No account: no plan has been set.'];
        const enforced = quotasFor(account, 'free', nowMs);
        return [...lines,
            `Quotas once plans are enforced: ${enforced.abdmCallsPerDay} ABDM calls/day, ${Math.round(enforced.backupStoredBytes / 1024 ** 3)} GiB backup, ` +
            `${enforced.backupUploadsPerDay} uploads/day, ${enforced.smsPerMonth} SMS and ${enforced.emailPerMonth} email a month.`
        ].join('\n');
    };

    const [command, ...rest] = words;
    if (command === 'show') return describe(await store.accountFor(member(rest[0], rest[1])));
    if (command === 'link') return describe(await store.link(rest[0] ?? '', member(rest[1], rest[2]), by()));
    if (command !== 'set') throw new Error(USAGE);

    const target = member(rest[0], rest[1]);
    const plan = rest[2];
    // A mistyped flag must not be dropped silently: the plan would still be set.
    if (!isPlanId(plan) || [...flags.keys()].some((name) => !['by', 'until', 'from'].includes(name))) throw new Error(USAGE);
    const actor = by();
    const until = flag('until');
    const from = flag('from');
    if (from && until) throw new Error('Use --from or --until, not both.');
    const wanted: Subscription = { plan, status: 'active', source: 'manual', ...(until ? { periodEnd: day(until) } : {}) };
    if (!from) return describe(await store.setSubscription(target, wanted, actor));

    const at = day(from);
    /** Today's plan, as it is when written, with the change after it. */
    const later = (current: Account | null): Subscription => {
        if (!current) throw new Error('There is no plan to change from. Set it without --from.');
        // A change already in effect is now the plan itself, with no end of its own.
        const applied = changed(current, nowMs);
        const { plan: was, status, source, periodEnd, graceUntil, period } = current;
        const kept: Subscription = applied
            // A prepaid plan keeps its end; the others are open-ended after a change.
            ? { plan: applied.plan, status: 'active', source, ...(source === 'prepaid' ? { periodEnd, graceUntil, period: applied.period ?? period } : {}) }
            : { plan: was, status, source, periodEnd, graceUntil, period };
        if (status === 'cancelled' || status === 'past_due' || endsAt(kept) < at) {
            throw new Error('The current plan is cancelled, unpaid or ends before that date. Set the new plan without --from.');
        }
        return { ...kept, next: { plan, at } };
    };
    return describe(await store.setSubscription(target, later, actor));
}
