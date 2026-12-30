import { useEffect, useId, useState, type FormEvent } from 'react';
import { account, deleteHistory, googleProfile, loginNumber, logOut, spacedNumber, type Account, type KeptVisit } from '../lib/account';
import { parseReference } from '../lib/booking';
import { dayMonth, dayNumber, istToday, timeLabel, weekday } from '../lib/dates';
import { savedVisits, type SavedVisit } from '../lib/visits';
import { navigate, onLinkClick } from '../navigation';
import { Icon } from './Icon';

const STATUS = { Requested: 'waiting', Accepted: 'confirmed', Declined: 'not available', Cancelled: 'cancelled' } as const;

export function VisitList({ visits }: { visits: SavedVisit[] }) {
    return (
        <ul className="flex flex-col gap-2">
            {visits.map((visit) => (
                <li key={visit.ref}>
                    <a href={`/booking/${visit.ref}`} onClick={onLinkClick(`/booking/${visit.ref}`)} className="flex items-center gap-3.5 rounded-xl bg-brand-wash px-4 py-3">
                        {visit.date && (
                            <span className="flex w-12 flex-col items-center leading-tight">
                                <span className="text-sm font-semibold text-body">{dayMonth(visit.date).split(' ')[1]}</span>
                                <strong className="font-display text-[1.75rem] font-extrabold">{dayNumber(visit.date)}</strong>
                            </span>
                        )}
                        <span className="flex-1 leading-snug">
                            <strong className="font-semibold">{visit.date && visit.time ? `${weekday(visit.date)}, ${timeLabel(visit.time)}` : 'Call back'}</strong>
                            <span className="block text-[0.9375rem] text-body">{visit.clinicName}, {STATUS[visit.status]}</span>
                        </span>
                        <Icon name="next" className="size-5 text-muted" />
                    </a>
                </li>
            ))}
        </ul>
    );
}

const PAST_STATUS = { Requested: 'not confirmed', Accepted: '', Declined: 'not available', Cancelled: 'cancelled' } as const;
const UNANSWERED_MS = 48 * 60 * 60 * 1000;

/** Still ahead: asked for or confirmed, and not yet over. */
function comingUp(visit: KeptVisit, now: number): boolean {
    if (visit.status !== 'Requested' && visit.status !== 'Accepted') return false;
    return visit.date ? visit.date >= istToday(now) : now - visit.requestedAt < UNANSWERED_MS;
}

const pastDate = (visit: KeptVisit) => `${dayMonth(visit.date ?? istToday(visit.requestedAt))} ${(visit.date ?? istToday(visit.requestedAt)).slice(0, 4)}`;

const asSaved = (visit: KeptVisit): SavedVisit => ({
    ref: visit.ref, clinicName: visit.clinicName, date: visit.date ?? null, time: visit.time ?? null, status: visit.status, savedAt: visit.requestedAt
});

/** `number` is null after a Google sign-in. */
function History({ visits, number }: { visits: KeptVisit[]; number: string | null }) {
    const now = Date.now();
    const coming = visits.filter((v) => comingUp(v, now)).sort((a, b) => `${a.date}${a.time}`.localeCompare(`${b.date}${b.time}`));
    const past = visits.filter((v) => !comingUp(v, now));
    if (!visits.length) return <p className="text-muted">{number ? 'Visits you book with this number appear here.' : 'Visits you book while logged in appear here.'}</p>;
    return (
        <>
            {coming.length > 0 && (
                <section>
                    <h2 className="mb-3 text-lg font-bold">Coming up</h2>
                    <VisitList visits={coming.map(asSaved)} />
                </section>
            )}
            {past.length > 0 && (
                <section>
                    <h2 className="mb-2 text-lg font-bold">Past</h2>
                    <ul>
                        {past.map((visit) => (
                            <li key={visit.ref} className="flex min-h-[68px] items-center gap-3.5 border-t border-line">
                                <span className="flex-1 leading-snug">
                                    <strong className="font-semibold">{visit.clinicName}</strong>
                                    <span className="block text-[0.9375rem] text-muted">{[pastDate(visit), PAST_STATUS[visit.status]].filter(Boolean).join(', ')}</span>
                                </span>
                                <a href={`/${visit.slug}`} onClick={onLinkClick(`/${visit.slug}`)} className="link flex min-h-[44px] items-center">Book again</a>
                            </li>
                        ))}
                    </ul>
                </section>
            )}
        </>
    );
}

/** Who is logged in, as far as this browser knows. */
function Profile({ number, busy, onLogOut }: { number: string | null; busy: boolean; onLogOut: () => void }) {
    const google = number ? null : googleProfile();
    const title = number ? `+91 ${spacedNumber(number)}` : google?.name ?? google?.email ?? 'Your account';
    const how = number ? 'Logged in with your mobile number' : google ? 'Logged in with Google' : 'Logged in';
    return (
        <section aria-label="Your account" className="flex items-center gap-3.5 rounded-xl border border-line p-4">
            <span aria-hidden="true" className="flex size-11 shrink-0 items-center justify-center rounded-full bg-brand-wash font-display text-lg font-extrabold">
                {number ? <Icon name="phone" /> : [...title][0]!.toUpperCase()}
            </span>
            <span className="min-w-0 flex-1 leading-snug">
                <strong className="block break-words font-semibold">{title}</strong>
                {google?.name && google.email && <span className="block truncate text-[0.9375rem] text-body" title={google.email}>{google.email}</span>}
                <span className="block text-[0.9375rem] text-muted">{how}</span>
            </span>
            <button type="button" className="link min-h-[44px] cursor-pointer" disabled={busy} onClick={onLogOut}>Log out</button>
        </section>
    );
}

export function VisitsPage() {
    const inputId = useId();
    const [visits] = useState(() => savedVisits());
    const [who, setWho] = useState<Account | null>(null);
    const [deleting, setDeleting] = useState(false);
    const [busy, setBusy] = useState(false);
    const [failed, setFailed] = useState(false);
    const [input, setInput] = useState('');
    const [invalid, setInvalid] = useState(false);
    useEffect(() => {
        document.title = 'Your visits · NalamBook';
        let live = true;
        void account().then((found) => {
            if (live) setWho(found);
        });
        return () => { live = false; };
    }, []);

    const submit = (event: FormEvent) => {
        event.preventDefault();
        const ref = parseReference(input);
        if (ref) navigate(`/booking/${ref}`);
        else setInvalid(true);
    };

    const leave = async (work: () => Promise<void>) => {
        setBusy(true);
        setFailed(false);
        try {
            await work();
            setWho({ state: 'out' });
            setDeleting(false);
        } catch {
            setFailed(true);
        } finally {
            setBusy(false);
        }
    };

    const page = 'mx-auto flex w-full max-w-[560px] flex-col gap-6 px-5 py-4 md:py-12';
    const number = loginNumber();
    const problem = failed && <p role="alert" className="text-danger">It did not go through. Try again.</p>;

    if (who?.state === 'in' && deleting) {
        const count = who.visits.length;
        return (
            <div className={page}>
                <h1 className="text-[2rem] font-extrabold leading-tight">Delete your history?</h1>
                <p className="text-body">
                    {count === 0 ? 'Everything' : count === 1 ? 'The 1 visit' : `All ${count} visits`} kept for {number ? spacedNumber(number) : 'your account'} {count < 2 ? 'is' : 'are'} removed, and you’re logged out everywhere. This can’t be undone.
                </p>
                <p className="text-body">Visits you’ve already booked still go ahead.</p>
                {problem}
                <button type="button" className="btn bg-danger text-white" disabled={busy} onClick={() => void leave(deleteHistory)}>Delete my history</button>
                <button type="button" className="btn btn-outline" disabled={busy} onClick={() => { setDeleting(false); setFailed(false); }}>Keep it</button>
            </div>
        );
    }

    if (who?.state === 'in') {
        const kept = new Set(who.visits.map((v) => v.ref));
        const elsewhere = visits.filter((v) => !kept.has(v.ref));
        return (
            <div className={page}>
                <h1 className="text-[2rem] font-extrabold leading-tight">Your visits</h1>
                <Profile number={number} busy={busy} onLogOut={() => void leave(logOut)} />
                <History visits={who.visits} number={number} />
                {elsewhere.length > 0 && (
                    <section>
                        <h2 className="mb-3 text-lg font-bold">Also on this device</h2>
                        <VisitList visits={elsewhere} />
                    </section>
                )}
                {problem}
                <button type="button" className="min-h-[44px] cursor-pointer self-start font-semibold text-danger" onClick={() => setDeleting(true)}>Delete my history</button>
            </div>
        );
    }

    return (
        <div className="mx-auto w-full max-w-[560px] px-5 py-4 md:py-12">
            <h1 className="text-[2rem] font-extrabold leading-tight">Your visits</h1>
            <div className="mt-6">
                {visits.length > 0 ? <VisitList visits={visits} /> : <p className="text-muted">Visits you ask for on this device appear here.</p>}
            </div>
            {who?.state === 'out' && (
                <section className="mt-6 flex flex-col items-start gap-3.5 rounded-xl border border-line p-5">
                    <div>
                        <h2 className="text-lg font-bold">See your visits on any phone</h2>
                        <p className="text-body">Log in to keep them together. You can book without it.</p>
                    </div>
                    <a href="/login" onClick={onLinkClick('/login')} className="btn btn-outline">Log in</a>
                </section>
            )}
            <form onSubmit={submit} className="mt-10 flex flex-col gap-3 sm:flex-row sm:items-end" noValidate>
                <div className="flex-1">
                    <label htmlFor={inputId} className="label">Have a reference?</label>
                    <input
                        id={inputId}
                        className="field uppercase tracking-[0.12em] tabular-nums"
                        placeholder="XXXX-XXXX-XXXX"
                        autoComplete="off"
                        autoCapitalize="characters"
                        spellCheck={false}
                        value={input}
                        onChange={(e) => setInput(e.target.value)}
                        aria-invalid={invalid}
                        aria-describedby={invalid ? `${inputId}-error` : undefined}
                    />
                </div>
                <button type="submit" className="btn btn-outline">Check</button>
            </form>
            {invalid && <p id={`${inputId}-error`} className="mt-2 text-[0.9375rem] text-danger">A reference has 12 letters and numbers.</p>}
        </div>
    );
}
