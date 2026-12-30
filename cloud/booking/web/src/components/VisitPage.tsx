import { useEffect, useId, useState, type FormEvent } from 'react';
import { loginNumber } from '../lib/account';
import { ApiError, bookingStatus, cancelBooking, type Visit } from '../lib/api';
import { downloadCalendar, visitCalendar } from '../lib/calendar';
import { formatReference, normalisePhone, parseReference, phoneDigest, type CancelNote } from '../lib/booking';
import { istToday, longDate, shortDate, timeLabel } from '../lib/dates';
import { seal } from '../lib/seal';
import { forgetVisit, saveVisit, savedVisits } from '../lib/visits';
import { navigate, onLinkClick } from '../navigation';
import { Icon } from './Icon';

type Lookup = { state: 'loading' } | { state: 'found'; visit: Visit } | { state: 'missing' } | { state: 'failed' };

const POLL_MS = 30 * 1000;
/** A request sent this recently may not be readable yet. */
const JUST_SENT_MS = 60 * 1000;

function useVisit(ref: string) {
    const [lookup, setLookup] = useState<Lookup>({ state: 'loading' });
    const [checking, setChecking] = useState(false);

    const check = () => {
        setChecking(true);
        bookingStatus(ref)
            .then((visit) => {
                setLookup({ state: 'found', visit });
                saveVisit({ ref, clinicName: visit.clinicName ?? 'Clinic', date: visit.slot?.date ?? null, time: visit.slot?.time ?? null, status: visit.status });
            })
            .catch((error) => {
                const gone = error instanceof ApiError && error.status === 404;
                const saved = savedVisits().find((v) => v.ref === ref);
                if (gone && saved && Date.now() - saved.savedAt < JUST_SENT_MS) {
                    setLookup({ state: 'found', visit: {
                        ref, status: 'Requested', clinicName: saved.clinicName, clinic: null,
                        slot: saved.date && saved.time ? { date: saved.date, time: saved.time } : null,
                        requestedAt: saved.savedAt, decidedAt: null
                    } });
                    return;
                }
                if (gone) forgetVisit(ref);
                // Keep showing what we had when a later check fails.
                setLookup((current) => (gone ? { state: 'missing' } : current.state === 'found' ? current : { state: 'failed' }));
            })
            .finally(() => setChecking(false));
    };

    useEffect(() => {
        setLookup({ state: 'loading' });
        check();
    }, [ref]);

    const waiting = lookup.state === 'found' && lookup.visit.status === 'Requested';
    useEffect(() => {
        if (!waiting) return;
        const again = () => {
            if (document.visibilityState === 'visible') check();
        };
        const timer = setInterval(again, POLL_MS);
        document.addEventListener('visibilitychange', again);
        return () => {
            clearInterval(timer);
            document.removeEventListener('visibilitychange', again);
        };
    }, [waiting, ref]);

    return { lookup, checking, check };
}

export function VisitPage({ reference }: { reference: string }) {
    const ref = parseReference(reference);
    if (!ref) return <Missing />;
    return <Found refCode={ref} />;
}

function Missing() {
    return (
        <div className="mx-auto w-full max-w-[560px] px-5 py-8">
            <h1 className="text-[2rem] font-extrabold leading-tight">We could not find that request</h1>
            <p className="mt-3 text-muted">An unanswered request is removed after 48 hours, and a confirmed visit the day after it.</p>
            <p className="mt-6"><a href="/visits" onClick={onLinkClick('/visits')} className="btn btn-outline">Check another reference</a></p>
        </div>
    );
}

function Found({ refCode }: { refCode: string }) {
    const { lookup, checking, check } = useVisit(refCode);
    useEffect(() => {
        document.title = 'Your visit · NalamBook';
    }, []);

    if (lookup.state === 'missing') return <Missing />;
    if (lookup.state === 'loading') return <p className="px-5 py-8 text-center text-muted" role="status">Checking…</p>;
    if (lookup.state === 'failed') {
        return (
            <div className="mx-auto w-full max-w-[560px] px-5 py-8">
                <div role="alert" className="rounded-[10px] bg-danger-wash px-4 py-4 text-danger">
                    <p className="font-semibold">The check did not go through.</p>
                    <button type="button" className="link min-h-[44px] cursor-pointer" onClick={check}>Try again</button>
                </div>
            </div>
        );
    }

    const { visit } = lookup;
    const { status, slot, clinic } = visit;
    const clinicName = visit.clinicName ?? 'The clinic';
    const address = clinic?.address || clinic?.city;
    const tel = clinic?.phone?.replace(/[^+\d]/g, '');
    const when = slot ? `${shortDate(slot.date)}, ${timeLabel(slot.time)}` : null;
    const link = `${window.location.origin}/booking/${visit.ref}`;
    const message = status === 'Accepted' && when
        ? `Visit at ${clinicName} on ${when}. ${link}`
        : `My visit request to ${clinicName}: ${link}`;
    const pill = {
        Requested: ['Waiting for the clinic', 'bg-wait-wash text-wait'],
        Accepted: ['Confirmed', 'bg-leaf-wash text-leaf'],
        Declined: ['Not available', 'bg-danger-wash text-danger'],
        Cancelled: ['Cancelled', 'bg-danger-wash text-danger']
    }[status] as [string, string];
    const live = (status === 'Requested' || status === 'Accepted') && (!slot || slot.date >= istToday());
    const forget = () => {
        forgetVisit(visit.ref);
        navigate('/visits');
    };

    return (
        <div className="mx-auto flex w-full max-w-[560px] flex-col gap-6 px-5 py-4 md:py-12" aria-live="polite">
            <div className="flex flex-col items-start gap-3">
                <span className={`inline-flex min-h-7 items-center rounded-full px-3 text-sm font-semibold ${pill[1]}`}>{pill[0]}</span>
                {status === 'Requested' && (
                    <>
                        <h1 className="text-[2rem] font-extrabold leading-tight">Request sent</h1>
                        <p className="text-[1.0625rem] text-body">{slot ? `${longDate(slot.date)}, ${timeLabel(slot.time)}` : 'The clinic will call you'}<br />{clinicName}</p>
                    </>
                )}
                {status === 'Accepted' && (
                    <h1 className="font-display font-extrabold">
                        {slot ? (
                            <>
                                <span className="block text-[3.25rem] leading-none tracking-tight md:text-[5rem]">{timeLabel(slot.time)}</span>
                                <span className="mt-2 block text-2xl md:text-[2rem]">{longDate(slot.date)}</span>
                            </>
                        ) : <span className="block text-[2rem] leading-tight">The clinic will call you with the time</span>}
                    </h1>
                )}
                {status === 'Declined' && (
                    <>
                        <h1 className="text-[1.75rem] font-extrabold leading-tight">{slot ? 'The clinic could not take this time' : 'The clinic could not take this request'}</h1>
                        <p className="text-body">{when ? `${when} · ${clinicName}` : clinicName}</p>
                    </>
                )}
            </div>

            {status === 'Requested' && (
                <>
                    <ol>
                        <Step done title="Request sent" note={shortStamp(visit.requestedAt)} />
                        <Step title="Clinic confirms" note="You’ll see it here" />
                        <Step last title="Your visit" note={when ?? 'The clinic will agree a time with you'} />
                    </ol>
                    <button type="button" className="btn btn-outline" onClick={check} disabled={checking}>{checking ? 'Checking…' : 'Check for an answer'}</button>
                </>
            )}

            {status === 'Accepted' && (
                <>
                    <p>
                        <strong className="font-semibold">{clinicName}</strong>
                        {clinic?.doctor && <><br /><span className="text-muted">{clinic.doctor}</span></>}
                        {address && <><br /><span className="text-muted">{address}</span></>}
                    </p>
                    <div className="flex flex-col gap-2.5">
                        {slot && (
                            <button type="button" className="btn btn-primary min-h-[52px]"
                                onClick={() => downloadCalendar(visitCalendar({ ref: visit.ref, date: slot.date, time: slot.time, clinic: clinicName, address }))}>
                                <Icon name="calendar" className="size-[18px]" />Add to calendar
                            </button>
                        )}
                        <div className="grid grid-flow-col gap-2.5">
                            <a className="btn btn-outline" target="_blank" rel="noopener noreferrer"
                                href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent([clinicName, address].filter(Boolean).join(', '))}`}>
                                <Icon name="pin" className="size-[18px]" />Directions
                            </a>
                            {tel && <a className="btn btn-outline" href={`tel:${tel}`}><Icon name="phone" className="size-[18px]" />Call</a>}
                        </div>
                    </div>
                </>
            )}

            {status === 'Cancelled' && (
                <div className="flex flex-col gap-2.5">
                    <h1 className="text-[1.75rem] font-extrabold leading-tight">This visit is cancelled</h1>
                    <p className="text-body">{when ? `${when} · ${clinicName}` : clinicName}</p>
                    {clinic && <a href={`/${clinic.slug}`} onClick={onLinkClick(`/${clinic.slug}`)} className="btn btn-primary">Book again</a>}
                </div>
            )}

            {live && clinic?.sealingPublicKey && <Changes visit={visit} onCancelled={check} />}

            {status === 'Declined' && (
                <div className="flex flex-col gap-2.5">
                    {clinic && <a href={`/${clinic.slug}`} onClick={onLinkClick(`/${clinic.slug}`)} className="btn btn-primary">Pick another time</a>}
                    {tel && <a className="btn btn-outline" href={`tel:${tel}`}><Icon name="phone" className="size-[18px]" />Call the clinic</a>}
                </div>
            )}

            <div>
                {(status === 'Requested' || status === 'Accepted') && (
                    <a className="flex min-h-14 items-center gap-3.5 border-t border-line font-medium" target="_blank" rel="noopener noreferrer"
                        href={`https://wa.me/?text=${encodeURIComponent(message)}`}>
                        <Icon name="chat" />
                        <span className="flex-1">{status === 'Accepted' ? 'Send the details on WhatsApp' : 'Send myself the link on WhatsApp'}</span>
                        <Icon name="next" className="size-[18px] text-muted" />
                    </a>
                )}
                <button type="button" className="flex min-h-14 w-full cursor-pointer items-center gap-3.5 border-t border-line text-left font-medium" onClick={forget}>
                    <Icon name="x" />Remove from this device
                </button>
                <p className="border-t border-line pt-3.5 text-[0.9375rem] text-muted">Reference <span className="tabular-nums">{formatReference(visit.ref)}</span></p>
            </div>
        </div>
    );
}

/** Change the time, or call the visit off. */
function Changes({ visit, onCancelled }: { visit: Visit; onCancelled: () => void }) {
    const [asking, setAsking] = useState(false);
    const [sending, setSending] = useState(false);
    const [failed, setFailed] = useState<string | null>(null);
    // Someone logged in need not type their number again.
    const [phone, setPhone] = useState(() => loginNumber() ?? '');
    const phoneId = useId();
    const clinic = visit.clinic!;
    const carried = { replaces: visit.ref };

    const cancel = async (event: FormEvent) => {
        event.preventDefault();
        if (sending) return;
        const number = normalisePhone(phone);
        if (!number) {
            setFailed('Enter the phone number you booked with.');
            return;
        }
        setSending(true);
        setFailed(null);
        try {
            const note: CancelNote = { v: 1, kind: 'cancel', ref: visit.ref, clinicId: clinic.clinicId, phone: number, sentAt: new Date().toISOString() };
            const plain = new TextEncoder().encode(JSON.stringify(note));
            const digest = await phoneDigest(number);
            const send = async (key: string) => cancelBooking(visit.ref, await seal(plain, key, clinic.clinicId), key, digest);
            try {
                await send(clinic.sealingPublicKey!);
            } catch (error) {
                // The clinic changed computers since this page loaded.
                const current = error instanceof ApiError ? error.body.sealingPublicKey : undefined;
                if (!(error instanceof ApiError && error.code === 'clinic_key_changed' && typeof current === 'string')) throw error;
                await send(current);
            }
            setAsking(false);
            onCancelled();
        } catch (error) {
            const code = error instanceof ApiError ? error.code : '';
            if (code === 'wrong_phone') setFailed('That is not the number this visit was booked with.');
            else if (code === 'too_many_tries') setFailed('Too many tries. Call the clinic to cancel.');
            else setFailed('It did not go through. Try again, or call the clinic.');
        } finally {
            setSending(false);
        }
    };

    if (asking) {
        return (
            <form onSubmit={cancel} noValidate className="flex flex-col gap-2.5 rounded-[10px] border border-line p-4" aria-label="Cancel this visit">
                <p className="font-semibold">Cancel this visit?</p>
                <div>
                    <label htmlFor={phoneId} className="label">Phone number you booked with</label>
                    <input id={phoneId} className="field tabular-nums" type="tel" inputMode="tel" autoComplete="tel" maxLength={20} value={phone}
                        onChange={(e) => setPhone(e.target.value)} aria-invalid={Boolean(failed)} aria-describedby={failed ? `${phoneId}-error` : undefined} />
                </div>
                {failed && <p id={`${phoneId}-error`} role="alert" className="text-danger">{failed}</p>}
                <button type="submit" className="btn btn-primary" disabled={sending}>{sending ? 'Cancelling…' : 'Yes, cancel it'}</button>
                <button type="button" className="btn btn-outline" onClick={() => { setAsking(false); setFailed(null); }} disabled={sending}>Keep it</button>
            </form>
        );
    }
    return (
        <div className="grid grid-flow-col gap-2.5">
            <a href={`/${clinic.slug}`} onClick={onLinkClick(`/${clinic.slug}`, carried)} className="btn btn-outline">Change time</a>
            <button type="button" className="btn btn-outline" onClick={() => setAsking(true)}>Cancel visit</button>
        </div>
    );
}

function shortStamp(ms: number): string {
    return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' }).format(ms);
}

function Step({ title, note, done, last }: { title: string; note: string; done?: boolean; last?: boolean }) {
    return (
        <li className="flex gap-3.5">
            <span className="flex flex-col items-center gap-1 pb-1">
                <span className={`grid size-6 place-items-center rounded-full ${done ? 'bg-brand text-white' : 'border-2 border-control'}`}>
                    {done && <Icon name="check" className="size-3.5" />}
                </span>
                {!last && <span className="min-h-4 w-0.5 flex-1 bg-line" />}
            </span>
            <span className="flex flex-col pb-3.5 leading-snug">
                <strong className="font-semibold">{title}<span className="sr-only">{done ? ', done' : ', still to come'}</span></strong>
                <span className="text-[0.9375rem] text-muted">{note}</span>
            </span>
        </li>
    );
}
