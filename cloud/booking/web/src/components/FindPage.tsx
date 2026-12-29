import { useEffect, useId, useState } from 'react';
import { ApiError, listClinics, listDirectory, type ClinicSummary, type Listing } from '../lib/api';
import { nearDate, timeLabel } from '../lib/dates';
import { areaCode, districtIn, inArea, saveArea, savedArea, stateIn, talukIn, usePinLookup, usePlaces, type Area, type State } from '../lib/places';
import { savedVisits } from '../lib/visits';
import { onLinkClick } from '../navigation';
import { AreaSelects, Field, Select } from './Form';
import { Icon } from './Icon';
import { VisitList } from './VisitsPage';

type Load =
    | { state: 'loading' }
    | { state: 'ready'; clinics: ClinicSummary[]; listings: Listing[]; more: boolean; partial?: boolean }
    | { state: 'failed'; offline: boolean };

/** One line of the directory: a clinic that books online, or one that takes calls. */
type Entry = { key: string; name: string; specialty: string; where: string; state?: number; district?: number; taluk?: number }
    & ({ clinic: ClinicSummary; listing?: undefined } | { listing: Listing; clinic?: undefined });

const digits = (phone: string) => phone.replace(/\D/g, '').slice(-10);

/** Clinics that book online, then the rest, each by name. A listing with a booking clinic's number is that clinic. */
function entries(clinics: ClinicSummary[], listings: Listing[]): Entry[] {
    const known = new Set(clinics.flatMap((c) => (c.phone ? [digits(c.phone)] : [])));
    return [
        ...clinics.map((clinic): Entry => ({
            key: clinic.clinicId, name: clinic.name, specialty: clinic.specialty, where: [clinic.address, clinic.city].filter(Boolean)[0] ?? '',
            state: clinic.state, district: clinic.district, taluk: clinic.taluk, clinic
        })),
        ...listings.filter((l) => !known.has(digits(l.phone))).map((listing): Entry => ({
            key: listing.id, name: listing.name, specialty: listing.specialty, where: listing.address,
            state: listing.state, district: listing.district, taluk: listing.taluk, listing
        }))
    ].sort((a, b) => Number(!a.clinic) - Number(!b.clinic) || a.name.localeCompare(b.name));
}

export function matchesQuery(entry: { name: string; specialty: string; where: string; clinic?: ClinicSummary }, query: string): boolean {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const haystack = [entry.name, entry.clinic?.doctor, entry.clinic?.city, entry.where, entry.specialty].join(' ').toLowerCase();
    return words.every((word) => haystack.includes(word));
}

function areaName(places: State[], area: Area): string {
    const taluk = talukIn(places, area)?.[1];
    const district = districtIn(places, area)?.[1];
    const state = stateIn(places, area.state)?.[1];
    return [taluk, district, state].filter(Boolean).slice(0, 2).join(', ') || 'All of India';
}

const CHIPS = 3;

export function FindPage() {
    const [load, setLoad] = useState<Load>({ state: 'loading' });
    const [query, setQuery] = useState('');
    const [specialty, setSpecialty] = useState<string | null>(null);
    const [onlineOnly, setOnlineOnly] = useState(false);
    const [area, setArea] = useState<Area>(savedArea);
    const [picking, setPicking] = useState(false);
    const [allChips, setAllChips] = useState(false);
    const [visits] = useState(() => savedVisits().slice(0, 2));
    const places = usePlaces();
    const searchId = useId();
    const code = areaCode(area);

    const fetchClinics = () => {
        setLoad({ state: 'loading' });
        let stale = false;
        // The clinics that book online still show when the directory cannot be read.
        Promise.all([listClinics(), listDirectory(code).catch(() => ({ listings: [], more: false, partial: true }))])
            .then(([clinics, directory]) => { if (!stale) setLoad({ state: 'ready', clinics, ...directory }); })
            .catch((error) => { if (!stale) setLoad({ state: 'failed', offline: error instanceof ApiError && error.code === 'offline' }); });
        return () => { stale = true; };
    };
    useEffect(fetchClinics, [code]);

    const choose = (next: Area) => {
        setArea(next);
        saveArea(next);
    };

    const all = load.state === 'ready' ? entries(load.clinics, load.listings).filter((e) => inArea(e, area)) : [];
    // Clinics type their own speciality, so "General practice" and "General Practice" are one.
    const specialties = [...new Map(all.map((e) => [e.specialty.toLowerCase(), e.specialty])).values()].sort();
    const shown = all.filter((e) => (!specialty || e.specialty.toLowerCase() === specialty.toLowerCase()) && (!onlineOnly || e.clinic) && matchesQuery(e, query));
    const chips = allChips ? specialties : specialties.slice(0, CHIPS);
    const where = areaName(places, area);
    const heading = area.district ? `Clinics in ${districtIn(places, area)?.[1] ?? '…'} district`
        : area.state ? `Clinics in ${stateIn(places, area.state)?.[1] ?? '…'}` : 'All clinics';

    if (picking) return <PlacePicker places={places} area={area} onDone={(next) => { choose(next); setPicking(false); }} />;

    const chip = (label: string, pressed: boolean, onClick: () => void) => (
        <button key={label} type="button" aria-pressed={pressed} onClick={onClick}
            className="min-h-[44px] shrink-0 cursor-pointer rounded-full border border-edge px-4 font-medium aria-pressed:border-ink aria-pressed:bg-ink aria-pressed:text-white">
            {label}
        </button>
    );

    return (
        <div className="mx-auto w-full max-w-[1120px] px-5 pb-12 pt-3 md:px-6 md:pt-12">
            <div className="max-w-[760px]">
                <h1 className="text-[2rem] font-extrabold leading-tight md:text-[3.25rem]">Find a clinic</h1>
                <div className="relative mt-4">
                    <Icon name="search" className="pointer-events-none absolute left-4 top-1/2 size-5 -translate-y-1/2 text-muted" />
                    <label htmlFor={searchId} className="sr-only">Clinic, area or speciality</label>
                    <input id={searchId} type="search" className="field h-14 !pl-12" placeholder="Clinic, area or speciality"
                        value={query} onChange={(event) => setQuery(event.target.value)} autoComplete="off" enterKeyHint="search" />
                </div>
                <button type="button" onClick={() => setPicking(true)}
                    className="mt-2.5 flex min-h-[52px] w-full cursor-pointer items-center gap-2.5 rounded-xl border border-edge px-3.5 text-left font-semibold md:hidden">
                    <Icon name="pin" className="size-5 text-brand" />
                    <span className="flex-1">{where}</span>
                    <span className="text-brand">Change</span>
                </button>
                <div role="group" aria-label="Show" className="mt-4 flex flex-wrap gap-2 md:hidden">
                    {chip('All', !specialty && !onlineOnly, () => { setSpecialty(null); setOnlineOnly(false); })}
                    {chip('Books online', onlineOnly, () => setOnlineOnly(!onlineOnly))}
                    {chips.map((s) => chip(s, specialty === s, () => setSpecialty(specialty === s ? null : s)))}
                    {!allChips && specialties.length > CHIPS && chip('More', false, () => setAllChips(true))}
                </div>
            </div>

            {visits.length > 0 && (
                <section aria-labelledby="your-visits" className="mt-8 max-w-[760px]">
                    <h2 id="your-visits" className="mb-2 text-lg font-bold">Your visits on this device</h2>
                    <VisitList visits={visits} />
                </section>
            )}

            <div className="mt-6 flex flex-wrap items-start gap-x-14 gap-y-8 md:mt-10">
                <aside aria-label="Filters" className="hidden max-w-[280px] flex-1 basis-[240px] flex-col gap-4 md:flex">
                    <AreaSelects places={places} area={area} onChange={choose} any />
                    <PinField label="Or PIN code" onArea={choose} />
                    <Select label="Speciality" value={specialty ?? ''} onChange={(v) => setSpecialty(v || null)}>
                        <option value="">Any speciality</option>
                        {specialties.map((s) => <option key={s} value={s}>{s}</option>)}
                    </Select>
                    <label className="flex min-h-[44px] cursor-pointer items-center gap-3 font-semibold">
                        <input type="checkbox" className="size-5 accent-brand" checked={onlineOnly} onChange={(e) => setOnlineOnly(e.target.checked)} />
                        Books online only
                    </label>
                </aside>

                <section aria-label="Clinics" className="min-w-0 flex-[999] basis-[560px]">
                    <h2 className="mb-3 hidden text-[1.25rem] font-bold md:block">{heading}</h2>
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
                            <p className="font-semibold">{all.length === 0 ? 'No clinics are listed here yet.' : 'No clinic matches your search.'}</p>
                            <p className="mt-1 text-muted">{all.length === 0 ? 'Choose a wider place, or add the clinic you know.' : 'Try the area name or a shorter word.'}</p>
                        </div>
                    )}
                    {shown.length > 0 && (
                        <ul className="border-b border-line">
                            {shown.map((entry) => (entry.clinic ? <ClinicRow key={entry.key} clinic={entry.clinic} /> : <ListingRow key={entry.key} listing={entry.listing!} />))}
                        </ul>
                    )}
                    {load.state === 'ready' && load.partial && (
                        <p className="mt-3 text-muted">Some clinics did not load. <button type="button" className="link min-h-[44px] cursor-pointer" onClick={fetchClinics}>Try again</button></p>
                    )}
                    {load.state === 'ready' && load.more && <p className="mt-3 text-muted">Choose a district to see every clinic there.</p>}
                    <div className="mt-6 flex flex-wrap items-center justify-between gap-x-6 gap-y-3 rounded-xl bg-ground p-5">
                        <p className="leading-snug">
                            <strong className="font-display text-lg font-bold">Clinic not here?</strong>
                            <span className="block text-body">Add it for free. We check it before it shows.</span>
                        </p>
                        <a href="/clinic/add" onClick={onLinkClick('/clinic/add')} className="btn btn-outline">List a clinic</a>
                    </div>
                </section>
            </div>
        </div>
    );
}

/** Fills the area from six digits. */
function PinField({ label, hint, onArea }: { label: string; hint?: string; onArea: (area: Area) => void }) {
    const [pin, setPin] = useState('');
    const [unknown, setUnknown] = useState(false);
    const pins = usePinLookup();
    return (
        <Field label={label} hint={hint} inputMode="numeric" autoComplete="postal-code" maxLength={6} value={pin}
            error={unknown ? 'We don’t know that PIN code. Choose below.' : undefined}
            onChange={(event) => {
                const next = event.target.value.replace(/\D/g, '');
                setPin(next);
                setUnknown(false);
                pins.lookup(next, (area) => (area ? onArea(area) : setUnknown(true)));
            }} />
    );
}

function PlacePicker({ places, area, onDone }: { places: State[]; area: Area; onDone: (area: Area) => void }) {
    const [draft, setDraft] = useState(area);
    return (
        <div className="mx-auto flex w-full max-w-[480px] flex-col gap-5 px-5 py-4">
            <h1 className="text-[2rem] font-extrabold leading-tight">Where?</h1>
            <PinField label="PIN code" hint="Fills in the rest for you." onArea={setDraft} />
            <p className="flex items-center gap-3 text-muted before:h-px before:flex-1 before:bg-line after:h-px after:flex-1 after:bg-line">or choose</p>
            <AreaSelects places={places} area={draft} onChange={setDraft} any />
            <button type="button" className="btn btn-primary mt-4" onClick={() => onDone(draft)}>Show clinics</button>
            <button type="button" className="link min-h-[44px] cursor-pointer" onClick={() => onDone({})}>All of India</button>
        </div>
    );
}

const Badge = ({ online }: { online: boolean }) => (
    <span className={`inline-flex min-h-7 items-center whitespace-nowrap rounded-full px-2.5 text-sm font-semibold ${online ? 'bg-brand-wash text-brand-deep' : 'bg-band text-body'}`}>
        {online ? 'Books online' : 'Call to book'}
    </span>
);

function ListingRow({ listing }: { listing: Listing }) {
    const to = `/clinic/${listing.id}`;
    const tel = `tel:${listing.phone.replace(/[^+\d]/g, '')}`;
    return (
        <li className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1 border-t border-line py-4 md:py-6">
            <div className="min-w-0 flex-1 basis-[260px]">
                <div className="flex flex-wrap items-center justify-between gap-x-3 md:justify-start">
                    <h3 className="text-lg font-bold md:text-[1.25rem]">
                        <a href={to} onClick={onLinkClick(to)} className="inline-flex min-h-[44px] items-center rounded-[6px]">{listing.name}</a>
                    </h3>
                    <Badge online={false} />
                </div>
                <p className="text-muted">{listing.specialty}, {listing.address}</p>
            </div>
            <a href={tel} className="inline-flex min-h-[44px] items-center gap-2 font-semibold md:btn md:btn-outline">
                <Icon name="phone" className="size-[18px]" />{listing.phone}
            </a>
        </li>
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
                <div className="flex flex-wrap items-center justify-between gap-x-3 md:justify-start">
                    <h3 className="text-lg font-bold md:text-[1.25rem]">
                        {/* On a phone the whole row opens the clinic. */}
                        <a href={to} onClick={onLinkClick(to)} className="inline-flex min-h-[44px] items-center rounded-[6px] max-md:after:absolute max-md:after:inset-0">{clinic.name}</a>
                    </h3>
                    <Badge online />
                </div>
                <p className="text-muted">{where}</p>
                <p className="mt-0.5 text-[0.9375rem] font-semibold text-brand md:hidden">
                    {first ? `Next: ${nearDate(first.date)}, ${timeLabel(first.time)}` : 'Asks to call you back'}
                </p>
            </div>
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
