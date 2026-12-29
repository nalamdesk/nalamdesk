import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { ApiError, findListing, post, type Listing } from '../lib/api';
import { districtIn, talukIn, usePlaces } from '../lib/places';
import { longDate, istToday } from '../lib/dates';
import { navigate, onLinkClick } from '../navigation';
import { Field, isMobile, Radios, Select, sendError } from './Form';
import { Icon } from './Icon';

type Load = { state: 'loading' } | { state: 'ready'; listing: Listing } | { state: 'gone' } | { state: 'failed' };

/** `/clinic/<id>`, and its `claim` and `report` forms. */
export function ListedPage({ id, action }: { id: string; action?: string }) {
    const [load, setLoad] = useState<Load>({ state: 'loading' });
    const fetchListing = () => {
        setLoad({ state: 'loading' });
        findListing(id)
            .then((listing) => setLoad({ state: 'ready', listing }))
            .catch((error) => setLoad({ state: error instanceof ApiError && error.status === 404 ? 'gone' : 'failed' }));
    };
    useEffect(fetchListing, [id]);
    useEffect(() => {
        if (load.state === 'ready') document.title = `${load.listing.name} · NalamBook`;
    }, [load]);

    return (
        <div className="mx-auto flex w-full max-w-[520px] flex-col gap-6 px-5 py-4 md:py-12">
            {load.state === 'loading' && <p role="status" className="text-muted">Loading…</p>}
            {load.state === 'failed' && (
                <div role="alert">
                    <p className="font-semibold">This page did not load.</p>
                    <button type="button" className="link min-h-[44px] cursor-pointer" onClick={fetchListing}>Try again</button>
                </div>
            )}
            {load.state === 'gone' && (
                <>
                    <h1 className="text-[2rem] font-extrabold leading-tight">This clinic is no longer listed</h1>
                    <a href="/" onClick={onLinkClick('/')} className="btn btn-outline">Find a clinic</a>
                </>
            )}
            {load.state === 'ready' && (
                action === 'claim' ? <Claim listing={load.listing} />
                    : action === 'report' ? <Report listing={load.listing} />
                        : <Details listing={load.listing} />
            )}
        </div>
    );
}

function Details({ listing }: { listing: Listing }) {
    const places = usePlaces();
    const area = [talukIn(places, listing)?.[1], districtIn(places, listing)?.[1]].filter(Boolean).join(', ');
    const map = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${listing.name}, ${listing.address}, ${area} ${listing.pin ?? ''}`)}`;
    const row = (to: string, title: string, text: string) => (
        <li className="border-t border-line">
            <a href={to} onClick={onLinkClick(to)} className="flex min-h-[60px] items-center gap-3.5 py-2.5">
                <span className="flex-1 leading-snug"><strong className="font-semibold">{title}</strong><span className="block text-[0.9375rem] text-muted">{text}</span></span>
                <Icon name="next" className="size-5 text-muted" />
            </a>
        </li>
    );
    return (
        <>
            <div>
                <span className="inline-flex min-h-7 items-center rounded-full bg-band px-2.5 text-sm font-semibold text-body">Call to book</span>
                <h1 className="mt-2.5 text-[2rem] font-extrabold leading-tight">{listing.name}</h1>
                <p className="mt-1 text-body">{listing.specialty}</p>
            </div>
            <p className="flex gap-3.5 text-body">
                <Icon name="pin" className="size-5 text-brand" />
                <span>{listing.address}<br />{[area, listing.pin].filter(Boolean).join(' ')}</span>
            </p>
            <div className="flex flex-col gap-2.5">
                <a href={`tel:${listing.phone.replace(/[^+\d]/g, '')}`} className="btn btn-primary"><Icon name="phone" className="size-[18px]" />Call {listing.phone}</a>
                <a href={map} target="_blank" rel="noopener noreferrer" className="btn btn-outline"><Icon name="pin" className="size-[18px]" />Directions</a>
            </div>
            <p className="text-body">This clinic doesn’t take bookings here yet. Call to ask for a time.</p>
            <ul className="border-b border-line">
                {!listing.claimed && row(`/clinic/${listing.id}/claim`, 'Is this your clinic?', 'Claim it to take bookings here')}
                {row(`/clinic/${listing.id}/report`, 'Report a mistake', 'Or ask us to remove it')}
            </ul>
            {listing.checkedAt && <p className="text-[0.9375rem] text-muted">Details checked on {longDate(istToday(listing.checkedAt))}</p>}
        </>
    );
}

/** A form that posts once, then says what happens next. */
function useSend(path: string) {
    const [state, setState] = useState<'idle' | 'sending' | 'sent'>('idle');
    const [failed, setFailed] = useState<string | null>(null);
    const send = async (data: unknown) => {
        if (state === 'sending') return;
        setState('sending');
        setFailed(null);
        try {
            await post(path, data);
            setState('sent');
        } catch (error) {
            setState('idle');
            setFailed(sendError(error instanceof ApiError ? error.code : ''));
        }
    };
    return { state, failed, send };
}

function Sent({ listing, children }: { listing: Listing; children: ReactNode }) {
    return (
        <>
            <h1 className="text-[2rem] font-extrabold leading-tight">Thank you</h1>
            <p role="status" className="text-body">{children}</p>
            <button type="button" className="btn btn-outline" onClick={() => navigate(`/clinic/${listing.id}`)}>Back to {listing.name}</button>
        </>
    );
}

function Claim({ listing }: { listing: Listing }) {
    const [name, setName] = useState('');
    const [role, setRole] = useState('Doctor');
    const [phone, setPhone] = useState('');
    const [errors, setErrors] = useState<{ name?: string; phone?: string }>({});
    const { state, failed, send } = useSend(`/api/listings/${listing.id}/claim`);
    const submit = (event: FormEvent) => {
        event.preventDefault();
        const found = { name: name.trim() ? undefined : 'Enter your name.', phone: isMobile(phone) ? undefined : 'Enter a 10 digit mobile number.' };
        setErrors(found);
        if (!found.name && !found.phone) void send({ name: name.trim(), role, phone });
    };
    if (state === 'sent') return <Sent listing={listing}>We’ll call the clinic on {listing.phone} to confirm it’s you.</Sent>;
    return (
        <form onSubmit={submit} noValidate className="flex flex-col gap-5">
            <div>
                <h1 className="text-[2rem] font-extrabold leading-tight">Claim {listing.name}</h1>
                <p className="mt-1.5 text-body">We’ll call the clinic on {listing.phone} to confirm it’s you.</p>
            </div>
            <Field label="Your name" autoComplete="name" maxLength={80} value={name} error={errors.name} onChange={(e) => setName(e.target.value)} />
            <Select label="Your role" value={role} onChange={setRole}>
                {['Doctor', 'Owner', 'Front desk'].map((r) => <option key={r} value={r}>{r}</option>)}
            </Select>
            <Field label="Your mobile number" type="tel" autoComplete="tel" maxLength={20} value={phone} error={errors.phone} onChange={(e) => setPhone(e.target.value)} />
            {failed && <p role="alert" className="rounded-[10px] bg-danger-wash px-4 py-3 text-danger">{failed}</p>}
            <button type="submit" disabled={state === 'sending'} className="btn btn-primary">Ask for the call</button>
            <p className="text-[0.9375rem] text-muted">Your name and number are used only for this check. They are never shown.</p>
        </form>
    );
}

type Reason = 'phone' | 'address' | 'closed' | 'duplicate' | 'remove';
export const REASONS: [Reason, string][] = [
    ['phone', 'The phone number is wrong'],
    ['address', 'The address is wrong'],
    ['closed', 'It has closed'],
    ['duplicate', 'It’s listed twice'],
    ['remove', 'It’s my clinic, please remove it']
];

function Report({ listing }: { listing: Listing }) {
    const [reason, setReason] = useState<Reason | null>(null);
    const [note, setNote] = useState('');
    const [missing, setMissing] = useState(false);
    const { state, failed, send } = useSend(`/api/listings/${listing.id}/report`);
    const submit = (event: FormEvent) => {
        event.preventDefault();
        setMissing(!reason);
        if (reason) void send({ reason, note: note.trim() });
    };
    if (state === 'sent') return <Sent listing={listing}>We’ll check it and correct the page.</Sent>;
    return (
        <form onSubmit={submit} noValidate className="flex flex-col gap-5">
            <h1 className="text-[1.75rem] font-extrabold leading-tight">What’s wrong with {listing.name}?</h1>
            <Radios legend="Choose one" options={REASONS} value={reason} onChange={setReason} />
            {missing && !reason && <p className="text-danger">Choose what is wrong.</p>}
            <Field label="What should it say? (optional)" maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} />
            {failed && <p role="alert" className="rounded-[10px] bg-danger-wash px-4 py-3 text-danger">{failed}</p>}
            <button type="submit" disabled={state === 'sending'} className="btn btn-primary">Send</button>
        </form>
    );
}
