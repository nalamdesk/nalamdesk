import { useEffect, useId, useState, type FormEvent } from 'react';
import { parseReference } from '../lib/booking';
import { dayMonth, dayNumber, timeLabel, weekday } from '../lib/dates';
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

export function VisitsPage() {
    const inputId = useId();
    const [visits] = useState(() => savedVisits());
    const [input, setInput] = useState('');
    const [invalid, setInvalid] = useState(false);
    useEffect(() => {
        document.title = 'Your visits · NalamBook';
    }, []);

    const submit = (event: FormEvent) => {
        event.preventDefault();
        const ref = parseReference(input);
        if (ref) navigate(`/booking/${ref}`);
        else setInvalid(true);
    };

    return (
        <div className="mx-auto w-full max-w-[560px] px-5 py-4 md:py-12">
            <h1 className="text-[2rem] font-extrabold leading-tight">Your visits</h1>
            <div className="mt-6">
                {visits.length > 0 ? <VisitList visits={visits} /> : <p className="text-muted">Visits you ask for on this device appear here.</p>}
            </div>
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
