import { useEffect, useId, useMemo, useState } from 'react';
import { ApiError, listClinics, type ClinicSummary } from '../lib/api';
import { nearDate, timeLabel } from '../lib/dates';
import { savedVisits } from '../lib/visits';
import { onLinkClick } from '../navigation';
import { Icon } from './Icon';
import { VisitList } from './VisitsPage';

type Load = { state: 'loading' } | { state: 'ready'; clinics: ClinicSummary[] } | { state: 'failed'; offline: boolean };

export function matchesQuery(clinic: ClinicSummary, query: string): boolean {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const haystack = [clinic.name, clinic.doctor, clinic.address, clinic.city, clinic.specialty].join(' ').toLowerCase();
    return words.every((word) => haystack.includes(word));
}

export function FindPage() {
    const [load, setLoad] = useState<Load>({ state: 'loading' });
    const [query, setQuery] = useState('');
    const [specialty, setSpecialty] = useState<string | null>(null);
    const [visits] = useState(() => savedVisits().slice(0, 2));
    const searchId = useId();

    const fetchClinics = () => {
        setLoad({ state: 'loading' });
        listClinics()
            .then((clinics) => setLoad({ state: 'ready', clinics }))
            .catch((error) => setLoad({ state: 'failed', offline: error instanceof ApiError && error.code === 'offline' }));
    };
    useEffect(fetchClinics, []);

    const clinics = load.state === 'ready' ? load.clinics : [];
    const specialties = useMemo(() => [...new Set(clinics.map((c) => c.specialty))].sort(), [load]);
    const shown = clinics.filter((c) => (!specialty || c.specialty === specialty) && matchesQuery(c, query));

    return (
        <div className="mx-auto w-full max-w-[1120px] px-5 pb-12 pt-3 md:px-6 md:pt-12">
            <div className="max-w-[680px]">
                <h1 className="text-[2rem] font-extrabold leading-tight md:text-[3.25rem]">Find your clinic</h1>
                <div className="relative mt-4">
                    <Icon name="search" className="pointer-events-none absolute left-4 top-1/2 size-5 -translate-y-1/2 text-muted" />
                    <label htmlFor={searchId} className="sr-only">Clinic, area or speciality</label>
                    <input
                        id={searchId}
                        type="search"
                        className="field h-14 !pl-12"
                        placeholder="Clinic, area or speciality"
                        value={query}
                        onChange={(event) => setQuery(event.target.value)}
                        autoComplete="off"
                        enterKeyHint="search"
                    />
                </div>
                {specialties.length > 1 && (
                    <div role="group" aria-label="Speciality" className="mt-4 flex gap-2 overflow-x-auto py-1">
                        {[null, ...specialties].map((s) => (
                            <button
                                key={s ?? 'all'}
                                type="button"
                                aria-pressed={s === specialty}
                                onClick={() => setSpecialty(s)}
                                className="min-h-[44px] shrink-0 cursor-pointer rounded-full border border-edge px-4 font-medium aria-pressed:border-ink aria-pressed:bg-ink aria-pressed:text-white"
                            >
                                {s ?? 'All'}
                            </button>
                        ))}
                    </div>
                )}
            </div>

            {visits.length > 0 && (
                <section aria-labelledby="your-visits" className="mt-8 max-w-[680px]">
                    <h2 id="your-visits" className="mb-2 text-lg font-bold">Your visits on this device</h2>
                    <VisitList visits={visits} />
                </section>
            )}

            <section aria-label="Clinics" className="mt-8">
                <p className="sr-only" aria-live="polite">{load.state === 'ready' && (shown.length === 1 ? '1 clinic' : `${shown.length} clinics`)}</p>
                {load.state === 'loading' && <p className="py-8 text-muted" role="status">Loading clinics…</p>}
                {load.state === 'failed' && (
                    <div role="alert" className="rounded-[10px] bg-danger-wash px-4 py-4 text-danger">
                        <p className="font-semibold">{load.offline ? 'You seem to be offline.' : 'The clinic list did not load.'}</p>
                        <button type="button" className="link min-h-[44px] cursor-pointer" onClick={fetchClinics}>Try again</button>
                    </div>
                )}
                {load.state === 'ready' && shown.length === 0 && (
                    <div className="border-t border-line py-8">
                        <p className="font-semibold">{clinics.length === 0 ? 'No clinics take online requests yet.' : 'No clinic matches your search.'}</p>
                        <p className="mt-1 text-muted">{clinics.length === 0 ? 'Clinics appear here once they turn on online booking.' : 'Try the area name or a shorter word.'}</p>
                    </div>
                )}
                {shown.length > 0 && (
                    <ul className="border-b border-line">
                        {shown.map((clinic) => <ClinicRow key={clinic.clinicId} clinic={clinic} />)}
                    </ul>
                )}
            </section>
        </div>
    );
}

function ClinicRow({ clinic }: { clinic: ClinicSummary }) {
    const to = `/${clinic.slug}`;
    const first = clinic.next[0];
    const sameDay = clinic.next.filter((slot) => slot.date === first?.date);
    const where = [clinic.specialty, clinic.city].join(', ');
    return (
        <li className="relative flex flex-wrap items-center justify-between gap-x-8 gap-y-3 border-t border-line py-4 md:py-6">
            <div className="min-w-0 flex-1 basis-[200px] md:basis-[260px]">
                <h2 className="text-lg font-bold md:text-[1.25rem]">
                    {/* On a phone the whole row opens the clinic. */}
                    <a href={to} onClick={onLinkClick(to)} className="-my-2.5 inline-flex min-h-[44px] items-center rounded-[6px] max-md:after:absolute max-md:after:inset-0">{clinic.name}</a>
                </h2>
                <p className="text-muted">{where}</p>
                <p className="mt-0.5 text-[0.9375rem] font-semibold text-brand md:hidden">
                    {first ? `Next: ${nearDate(first.date)}, ${timeLabel(first.time)}` : 'Asks to call you back'}
                </p>
            </div>
            <Icon name="next" className="size-5 text-muted md:hidden" />
            <div className="hidden flex-wrap items-center gap-2 md:flex">
                {first ? (
                    <>
                        <span className="min-w-[92px] text-[0.9375rem] font-semibold text-body first-letter:uppercase">{nearDate(first.date)}</span>
                        {sameDay.map((slot) => (
                            <a key={slot.slotId} href={to} onClick={onLinkClick(to, { slotId: slot.slotId })} className="btn btn-outline !min-h-[44px] !px-3.5" aria-label={`${timeLabel(slot.time)} ${nearDate(slot.date)} at ${clinic.name}`}>
                                {timeLabel(slot.time)}
                            </a>
                        ))}
                        <a href={to} onClick={onLinkClick(to)} className="link flex min-h-[44px] items-center px-1.5" aria-label={`More times at ${clinic.name}`}>More</a>
                    </>
                ) : (
                    <a href={to} onClick={onLinkClick(to)} className="btn btn-outline !min-h-[44px]"><Icon name="phone" className="size-[18px]" />Ask for a call</a>
                )}
            </div>
        </li>
    );
}
