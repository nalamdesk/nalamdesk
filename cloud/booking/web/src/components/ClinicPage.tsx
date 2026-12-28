import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ApiError, findClinic, listSlots, submitBooking, type ClinicSummary, type OpenSlot } from '../lib/api';
import { NAME_MAX, newReference, normalisePhone, phoneDigest, REASON_MAX, type BookingPayload } from '../lib/booking';
import { addDays, clockLabel, dayMonth, dayNumber, hoursLines, istToday, longDate, shortDate, timeLabel, weekday, weekdayIndex } from '../lib/dates';
import { seal } from '../lib/seal';
import { saveVisit } from '../lib/visits';
import { navigate, onLinkClick, type Place } from '../navigation';
import { SiteHeader } from './Chrome';
import { Icon } from './Icon';

type Load<T> = { state: 'loading' } | { state: 'ready'; value: T } | { state: 'failed'; missing?: boolean };
/** A chosen slot, or `callback` for "call me back about any time". */
type Choice = OpenSlot | 'callback' | null;

const WIDE = '(min-width: 65rem)';

/** True from 1040px, where the week fits side by side. */
function useWide(): boolean {
    const query = () => window.matchMedia?.(WIDE);
    const [wide, setWide] = useState(() => query()?.matches ?? false);
    useEffect(() => {
        const media = query();
        if (!media) return;
        const update = () => setWide(media.matches);
        media.addEventListener('change', update);
        return () => media.removeEventListener('change', update);
    }, []);
    return wide;
}

const directions = (clinic: ClinicSummary) =>
    `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${clinic.name}, ${clinic.address || clinic.city}`)}`;

function describeError(error: unknown): string {
    if (!(error instanceof ApiError)) return 'Something went wrong while locking your details. Please try again.';
    switch (error.code) {
        case 'offline': return 'You seem to be offline. Your request was not sent.';
        case 'slot_taken': return 'Someone has just asked for that time. Please pick another.';
        case 'unknown_slot': return 'That time is no longer offered. Please pick another.';
        case 'too_many_open_requests': return 'This phone number already has two requests waiting at this clinic. Please wait for the clinic to answer.';
        case 'unknown_clinic': return 'This clinic has stopped taking online requests.';
        case 'clinic_unavailable': return 'This clinic is setting up a new computer and cannot take online requests yet. Please try again later.';
        default: return 'The request did not go through. Please try again in a moment.';
    }
}

export function ClinicPage({ slug, place }: { slug: string; place: Place }) {
    const [clinic, setClinic] = useState<Load<ClinicSummary>>({ state: 'loading' });
    const [slots, setSlots] = useState<Load<OpenSlot[]>>({ state: 'loading' });
    const [day, setDay] = useState<string | null>(null);
    // A reload of the details step gets its choice back from the history entry.
    const [choice, setChoice] = useState<Choice>(place.state?.callback ? 'callback' : null);
    const [error, setError] = useState<string | null>(null);
    const wanted = useRef(place.state?.slotId);
    const form = useForm();

    const loadSlots = (clinicId: string) => {
        setSlots({ state: 'loading' });
        listSlots(clinicId)
            .then((list) => {
                setSlots({ state: 'ready', value: list });
                const picked = list.find((s) => s.slotId === wanted.current);
                wanted.current = undefined;
                if (picked) setChoice(picked);
                // The time carried by a reloaded details step has gone.
                else if (window.history.state?.step === 'details' && !window.history.state.callback) navigate(window.location.pathname, window.history.state.replaces ? { replaces: window.history.state.replaces } : null, { replace: true });
                setDay((current) => picked?.date ?? (current && list.some((s) => s.date === current) ? current : list[0]?.date ?? null));
            })
            .catch(() => setSlots({ state: 'failed' }));
    };

    const loadClinic = () => {
        setClinic({ state: 'loading' });
        findClinic(slug)
            .then((value) => {
                setClinic({ state: 'ready', value });
                loadSlots(value.clinicId);
            })
            .catch((failure) => setClinic({ state: 'failed', missing: failure instanceof ApiError && failure.status === 404 }));
    };
    useEffect(loadClinic, [slug]);
    // An effect, so a clinic that answers after the patient has left cannot rename the next page.
    useEffect(() => {
        if (clinic.state === 'ready') document.title = `${clinic.value.name} · NalamBook`;
    }, [clinic]);

    const details = place.state?.step === 'details' && choice !== null;
    // Set when the patient came from a visit to pick another time for it.
    const replaces = place.state?.replaces;
    const toTimes = () => {
        setError(null);
        window.history.back();
    };

    if (clinic.state !== 'ready') {
        return (
            <>
                <SiteHeader />
                <main id="main" className="mx-auto w-full max-w-[1120px] flex-1 px-5 py-8 md:px-6">
                    {clinic.state === 'loading' && <p className="text-muted" role="status">Loading the clinic…</p>}
                    {clinic.state === 'failed' && clinic.missing && (
                        <>
                            <h1 className="text-[2rem] font-extrabold leading-tight">This clinic is not taking online requests</h1>
                            <p className="mt-4"><a href="/" onClick={onLinkClick('/')} className="btn btn-primary">Find a clinic</a></p>
                        </>
                    )}
                    {clinic.state === 'failed' && !clinic.missing && (
                        <div role="alert" className="rounded-[10px] bg-danger-wash px-4 py-4 text-danger">
                            <p className="font-semibold">The clinic did not load. Check your internet connection.</p>
                            <button type="button" className="link min-h-[44px] cursor-pointer" onClick={loadClinic}>Try again</button>
                        </div>
                    )}
                </main>
            </>
        );
    }

    const value = clinic.value;
    const chosen = choice === 'callback' ? 'The clinic will call you' : choice ? `${shortDate(choice.date)}, ${timeLabel(choice.time)}` : null;
    const toDetails = () => {
        setError(null);
        const carried = choice === 'callback' ? { callback: true } : { slotId: choice?.slotId };
        navigate(window.location.pathname, { step: 'details', ...carried, replaces });
    };

    const picker = (
        <TimePicker
            slots={slots}
            hours={value.hours}
            day={day}
            choice={choice}
            onDay={setDay}
            onChoose={setChoice}
            onRetry={() => loadSlots(value.clinicId)}
        />
    );
    const detailsStep = choice && (
        <DetailsForm
            clinic={value}
            choice={choice}
            chosen={chosen!}
            form={form}
            replaces={replaces}
            onChange={toTimes}
            onError={(failure) => {
                setError(describeError(failure));
                if (failure instanceof ApiError && (failure.code === 'slot_taken' || failure.code === 'unknown_slot')) {
                    setChoice(null);
                    window.history.back();
                    loadSlots(value.clinicId);
                }
            }}
        />
    );
    const alert = error && <p role="alert" className="mb-4 rounded-[10px] bg-danger-wash px-4 py-3 text-danger">{error}</p>;

    return (
        <>
            <SiteHeader back={details ? { label: 'Back to times', onClick: toTimes } : undefined} />
            <main id="main" className="mx-auto flex w-full max-w-[1120px] flex-1 flex-col md:flex-row md:flex-wrap md:items-start md:gap-x-16 md:gap-y-8 md:px-6 md:py-12">
                <aside className={`px-5 pb-5 pt-2 md:w-full md:p-0 min-[65rem]:w-[300px] ${details ? 'max-md:hidden' : ''}`}>
                    <ClinicInfo clinic={value} />
                </aside>
                <section className="flex flex-1 flex-col max-md:before:block max-md:before:h-2 max-md:before:bg-band md:min-w-0 md:basis-[560px] md:overflow-hidden md:rounded-2xl md:border md:border-line">
                    <div className="flex-1 px-5 py-5 md:px-7 md:py-6">
                        {replaces && (
                            <p className="mb-4 rounded-[10px] bg-wait-wash px-4 py-3 text-wait">
                                Pick the new time. Your visit stays as it is until the clinic confirms this one. Use the same phone number.
                            </p>
                        )}
                        {alert}
                        {details ? detailsStep : picker}
                    </div>
                    {!details && (
                        <div className="sticky bottom-0 flex items-center justify-between gap-4 border-t border-line bg-surface px-5 py-3.5 md:static md:bg-ground md:px-7">
                            <p className="font-semibold" aria-live="polite">{chosen ?? 'Pick a time'}</p>
                            <button type="button" className="btn btn-primary" disabled={!choice} onClick={toDetails}>Continue</button>
                        </div>
                    )}
                </section>
            </main>
        </>
    );
}

function ClinicInfo({ clinic }: { clinic: ClinicSummary }) {
    const lines = hoursLines(clinic.hours);
    const where = clinic.address || clinic.city;
    return (
        <div className="flex flex-col gap-3 md:gap-6">
            <div>
                <h1 className="text-[1.75rem] font-extrabold leading-tight md:text-[2.375rem]">{clinic.name}</h1>
                <p className="mt-1 text-muted">{[clinic.doctor, clinic.specialty].filter(Boolean).join(', ')}</p>
                <p className="text-muted md:hidden">{where}</p>
            </div>
            <div className="grid grid-flow-col gap-2 md:hidden">
                {clinic.phone && <a href={`tel:${clinic.phone.replace(/[^+\d]/g, '')}`} className="btn btn-outline"><Icon name="phone" className="size-[18px]" />Call</a>}
                <a href={directions(clinic)} target="_blank" rel="noopener noreferrer" className="btn btn-outline"><Icon name="pin" className="size-[18px]" />Directions</a>
            </div>
            <ul className="hidden flex-col gap-4 text-body md:flex">
                <li className="flex gap-3.5">
                    <Icon name="pin" className="mt-0.5 size-5 text-brand" />
                    <span>{where}<br /><a href={directions(clinic)} target="_blank" rel="noopener noreferrer" className="link -mb-2.5 inline-flex min-h-[44px] items-center">Directions</a></span>
                </li>
                {lines.length > 0 && (
                    <li className="flex gap-3.5">
                        <Icon name="clock" className="mt-0.5 size-5 text-brand" />
                        <span>{lines.map((line) => <span key={line} className="block">{line}</span>)}</span>
                    </li>
                )}
                {clinic.phone && (
                    <li className="flex gap-3.5">
                        <Icon name="phone" className="mt-0.5 size-5 text-brand" />
                        <a href={`tel:${clinic.phone.replace(/[^+\d]/g, '')}`} className="link -my-2.5 inline-flex min-h-[44px] items-center">{clinic.phone}</a>
                    </li>
                )}
            </ul>
        </div>
    );
}

const PERIODS = [
    { label: 'Morning', has: (time: string) => time < '12:00' },
    { label: 'Afternoon', has: (time: string) => time >= '12:00' && time < '16:00' },
    { label: 'Evening', has: (time: string) => time >= '16:00' }
];

function TimePicker(props: {
    slots: Load<OpenSlot[]>;
    day: string | null;
    choice: Choice;
    onDay: (day: string) => void;
    onChoose: (choice: Choice) => void;
    onRetry: () => void;
    hours: ClinicSummary['hours'];
}) {
    const { slots, day, choice } = props;
    const wide = useWide();
    const [page, setPage] = useState<number | null>(null);
    const list = slots.state === 'ready' ? slots.value : [];
    const today = istToday();
    const last = list[list.length - 1]?.date;
    const days: string[] = [];
    for (let d = today; last && d <= last; d = addDays(d, 1)) days.push(d);
    const pages = Math.max(1, Math.ceil(days.length / 6));
    // Until the patient pages through, show the week that holds the chosen or first open day.
    const shownPage = Math.min(page ?? Math.max(0, Math.floor(days.indexOf(day ?? '') / 6)), pages - 1);
    const selected = (slot: OpenSlot) => choice !== 'callback' && choice?.slotId === slot.slotId;
    const time = (slot: OpenSlot, label: string) => (
        <button
            key={slot.slotId}
            type="button"
            aria-pressed={selected(slot)}
            aria-label={`${timeLabel(slot.time)}, ${shortDate(slot.date)}`}
            className="choice"
            onClick={() => props.onChoose(slot)}
        >
            {label}
        </button>
    );

    return (
        <div className="flex flex-col gap-5">
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                <h2 className="text-xl font-bold md:text-2xl">Choose a time</h2>
                {!wide && day && <span className="text-[0.9375rem] text-muted">{longDate(day)}</span>}
                {wide && pages > 1 && (
                    <div className="flex gap-2">
                        <button type="button" className="choice grid w-12 place-items-center" aria-label="Earlier days" disabled={shownPage === 0} onClick={() => setPage(shownPage - 1)}><Icon name="back" /></button>
                        <button type="button" className="choice grid w-12 place-items-center" aria-label="Later days" disabled={shownPage === pages - 1} onClick={() => setPage(shownPage + 1)}><Icon name="next" /></button>
                    </div>
                )}
            </div>

            {slots.state === 'loading' && <p className="py-6 text-muted" role="status">Loading open times…</p>}
            {slots.state === 'failed' && (
                <p>
                    Open times did not load.{' '}
                    <button type="button" className="link min-h-[44px] cursor-pointer" onClick={props.onRetry}>Try again</button>
                </p>
            )}
            {slots.state === 'ready' && list.length === 0 && (
                <p className="text-muted">The clinic has no times online for the next two weeks. You can still ask them to call you.</p>
            )}

            {!wide && days.length > 0 && (
                <>
                    <div role="group" aria-label="Day" className="-mx-5 flex gap-[5px] overflow-x-auto px-5 py-1">
                        {days.map((d) => (
                            <button
                                key={d}
                                type="button"
                                aria-pressed={d === day}
                                aria-label={longDate(d)}
                                disabled={!list.some((s) => s.date === d)}
                                onClick={() => props.onDay(d)}
                                className="flex h-16 min-w-[46px] flex-1 cursor-pointer flex-col items-center justify-center rounded-[10px] border border-line text-[0.8125rem] font-medium disabled:cursor-not-allowed disabled:border-transparent disabled:bg-ground disabled:text-muted aria-pressed:border-ink aria-pressed:bg-ink aria-pressed:text-white"
                            >
                                <span>{weekday(d)}</span>
                                <span className="text-[1.25rem] font-bold leading-tight">{dayNumber(d)}</span>
                            </button>
                        ))}
                    </div>
                    {PERIODS.map((period) => {
                        const times = list.filter((s) => s.date === day && period.has(s.time));
                        return times.length > 0 && (
                            <div key={period.label}>
                                <h3 className="mb-2.5 text-[0.9375rem] font-semibold text-muted">{period.label}</h3>
                                <div role="group" aria-label={period.label} className="grid grid-cols-3 gap-2">{times.map((s) => time(s, clockLabel(s.time)))}</div>
                            </div>
                        );
                    })}
                </>
            )}

            {wide && days.length > 0 && (
                <div className="grid min-h-[320px] grid-cols-6 items-start gap-2.5">
                    {days.slice(shownPage * 6, shownPage * 6 + 6).map((d) => {
                        const times = list.filter((s) => s.date === d);
                        return (
                            <div key={d} role="group" aria-label={longDate(d)} className="flex flex-col gap-2">
                                <p className="pb-1 text-center leading-snug"><span className="font-bold">{weekday(d)}</span><br /><span className="text-[0.9375rem] text-muted">{dayMonth(d)}</span></p>
                                {times.map((s) => time(s, timeLabel(s.time)))}
                                {times.length === 0 && <p className="grid h-12 place-items-center text-[0.9375rem] text-muted">{props.hours?.[weekdayIndex(d)]?.length === 0 ? 'Closed' : 'No times'}</p>}
                            </div>
                        );
                    })}
                </div>
            )}

            {slots.state !== 'loading' && (
                <button
                    type="button"
                    aria-pressed={choice === 'callback'}
                    onClick={() => props.onChoose('callback')}
                    className="choice flex min-h-[56px] items-center justify-between gap-3 px-4 text-left md:self-start"
                >
                    <span>No time suits? Ask for a call</span>
                    <Icon name="phone" className="size-[18px]" />
                </button>
            )}
        </div>
    );
}

/** Held by the page, so going back to change the time keeps what was typed. */
function useForm() {
    const [name, setName] = useState('');
    const [phone, setPhone] = useState('');
    const [reason, setReason] = useState('');
    const [consent, setConsent] = useState(false);
    return { name, setName, phone, setPhone, reason, setReason, consent, setConsent };
}

function DetailsForm(props: {
    clinic: ClinicSummary;
    choice: Exclude<Choice, null>;
    chosen: string;
    form: ReturnType<typeof useForm>;
    replaces?: string;
    onChange: () => void;
    onError: (error: unknown) => void;
}) {
    const { clinic, choice, form } = props;
    const id = useId();
    const ids = { name: `${id}name`, phone: `${id}phone`, reason: `${id}reason`, consent: `${id}consent`, phoneHelp: `${id}help` };
    const heading = useRef<HTMLHeadingElement>(null);
    const [touched, setTouched] = useState(false);
    const [sending, setSending] = useState(false);
    useEffect(() => heading.current?.focus(), []);

    const cleanName = form.name.replace(/\s+/g, ' ').trim();
    const cleanPhone = normalisePhone(form.phone);
    const nameError = touched && !cleanName ? 'Enter the patient’s name.' : null;
    const phoneError = touched && !cleanPhone ? 'Enter a phone number with 10 to 15 digits.' : null;
    const consentError = touched && !form.consent ? 'Tick the box so we can send your details to the clinic.' : null;

    const submit = async (event: FormEvent) => {
        event.preventDefault();
        setTouched(true);
        if (!cleanName || !cleanPhone || !form.consent || sending) return;
        setSending(true);
        try {
            const slot = choice === 'callback' ? null : choice;
            let sealingKey = clinic.sealingPublicKey;
            let resealed = false;
            // One retry with a fresh reference covers the 1-in-2^60 collision,
            // and one more resealed to the clinic's current key covers a form
            // opened before the clinic changed computers.
            for (let attempt = 0; ; attempt++) {
                const ref = newReference();
                const payload: BookingPayload = {
                    v: 1,
                    ref,
                    clinicId: clinic.clinicId,
                    slotId: slot?.slotId ?? null,
                    slot: slot ? { date: slot.date, time: slot.time } : null,
                    name: cleanName,
                    phone: cleanPhone,
                    reason: form.reason.trim(),
                    sentAt: new Date().toISOString(),
                    ...(props.replaces && { replaces: props.replaces })
                };
                const sealed = await seal(new TextEncoder().encode(JSON.stringify(payload)), sealingKey, clinic.clinicId);
                try {
                    await submitBooking({ clinicId: clinic.clinicId, ref, slotId: payload.slotId, phoneDigest: await phoneDigest(cleanPhone), sealed, sealedTo: sealingKey });
                    saveVisit({ ref, clinicName: clinic.name, date: slot?.date ?? null, time: slot?.time ?? null, status: 'Requested' });
                    navigate(`/booking/${ref}`, null, { replace: true });
                    return;
                } catch (error) {
                    if (attempt === 0 && error instanceof ApiError && error.code === 'ref_taken') continue;
                    const current = error instanceof ApiError ? error.body.sealingPublicKey : undefined;
                    if (!resealed && error instanceof ApiError && error.code === 'clinic_key_changed' && typeof current === 'string') {
                        sealingKey = current;
                        resealed = true;
                        continue;
                    }
                    throw error;
                }
            }
        } catch (error) {
            props.onError(error);
        } finally {
            setSending(false);
        }
    };

    const problem = (text: string | null, describes: string): ReactNode =>
        text && <p id={`${describes}-error`} className="mt-1.5 text-[0.9375rem] text-danger">{text}</p>;

    return (
        <form onSubmit={submit} noValidate className="flex flex-col gap-5">
            <h2 ref={heading} tabIndex={-1} className="text-[1.75rem] font-extrabold leading-tight outline-none md:text-2xl md:font-bold">Who is the visit for?</h2>
            <div className="flex items-center justify-between gap-3 rounded-xl bg-brand-wash px-4 py-2.5">
                <p><strong className="font-bold">{props.chosen}</strong><br /><span className="text-[0.9375rem] text-body">{clinic.name}</span></p>
                <button type="button" className="link min-h-[44px] cursor-pointer px-1" onClick={props.onChange}>Change</button>
            </div>

            <div className="grid gap-5 md:grid-cols-2">
                <div>
                    <label htmlFor={ids.name} className="label">Patient’s name</label>
                    <input id={ids.name} className="field" autoComplete="name" maxLength={NAME_MAX} value={form.name} onChange={(e) => form.setName(e.target.value)}
                        aria-invalid={Boolean(nameError)} aria-describedby={nameError ? `${ids.name}-error` : undefined} />
                    {problem(nameError, ids.name)}
                </div>
                <div>
                    <label htmlFor={ids.phone} className="label">Phone number</label>
                    <input id={ids.phone} className="field tabular-nums" type="tel" inputMode="tel" autoComplete="tel" maxLength={20} value={form.phone} onChange={(e) => form.setPhone(e.target.value)}
                        aria-invalid={Boolean(phoneError)} aria-describedby={phoneError ? `${ids.phone}-error` : undefined} />
                    {problem(phoneError, ids.phone)}
                </div>
            </div>
            <div>
                <label htmlFor={ids.reason} className="label">Reason <span className="font-normal text-muted">(optional)</span></label>
                <textarea id={ids.reason} className="field" rows={2} maxLength={REASON_MAX} value={form.reason} onChange={(e) => form.setReason(e.target.value)} />
            </div>
            <div>
                <label htmlFor={ids.consent} className="flex gap-3 text-[0.9375rem] text-body">
                    <input id={ids.consent} type="checkbox" className="mt-0.5 size-[22px] shrink-0 accent-brand" checked={form.consent} onChange={(e) => form.setConsent(e.target.checked)}
                        aria-invalid={Boolean(consentError)} aria-describedby={consentError ? `${ids.consent}-error` : undefined} />
                    <span>Share these details with {clinic.name}. Only the clinic can read them.</span>
                </label>
                <a href="/privacy" target="_blank" rel="noopener" className="link ml-[34px] inline-flex min-h-[44px] items-center text-[0.9375rem]">How it works</a>
                {problem(consentError, ids.consent)}
            </div>
            <button type="submit" className="btn btn-primary min-h-[52px] md:self-end md:px-8" disabled={sending}>{sending ? 'Sending…' : 'Send request'}</button>
        </form>
    );
}
