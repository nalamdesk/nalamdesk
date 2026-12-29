import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { ApiError, reviewRequest, type Listing, type NewListing } from '../lib/api';
import { usePlaces, type State } from '../lib/places';
import { finishSignIn, forgetToken, savedToken, signOut, startSignIn } from '../lib/reviewSignIn';
import { SPECIALTIES } from '../lib/specialties';
import { AreaSelects, Field, Select } from './Form';
import { REASONS } from './ListedPage';

type Pending = Listing & { sender?: { phone: string; worksThere: boolean }; sentAt: number };
type Entry =
    | { item: Pending & { kind: 'listing' }; alike: Listing[] }
    | { item: { id: string; kind: 'report'; reason: string; note?: string; sentAt: number }; listing: Listing | null }
    | { item: { id: string; kind: 'claim'; name: string; role: string; phone: string; sentAt: number }; listing: Listing | null };

const TABS = [['listing', 'New'], ['report', 'Reports'], ['claim', 'Claims'], ['published', 'Published']] as const;
type Tab = (typeof TABS)[number][0];
type Call = <T>(path: string, method?: string, data?: unknown) => Promise<T>;

const when = (ms: number) => new Date(ms).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
const mapLink = (l: Listing) => `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${l.name}, ${l.address} ${l.pin ?? ''}`)}`;

export function ReviewPage() {
    const [token, setToken] = useState<string | null>(savedToken);
    const [problem, setProblem] = useState<string | null>(null);

    useEffect(() => {
        document.title = 'Review clinics · NalamBook';
        const params = new URLSearchParams(window.location.search);
        if (params.has('code')) finishSignIn(params).then(setToken).catch(() => setProblem('Sign-in did not work. Try again.'));
    }, []);

    return (
        <div className="min-h-dvh bg-band">
            <header className="border-b border-line bg-surface">
                <div className="mx-auto flex min-h-[64px] max-w-[1240px] items-center justify-between gap-4 px-5">
                    <a href="/" className="flex min-h-[44px] items-center gap-2"><img src="/mark.svg" alt="" width="28" height="28" /><span className="font-display text-[1.25rem] font-bold">NalamBook</span></a>
                    {token && <button type="button" className="link min-h-[44px] cursor-pointer" onClick={() => void signOut()}>Sign out</button>}
                </div>
            </header>
            <main id="main" className="mx-auto w-full max-w-[1240px] px-5 py-6">
                {problem && <p role="alert" className="mb-4 rounded-[10px] bg-danger-wash px-4 py-3 text-danger">{problem}</p>}
                {token
                    ? <Console token={token} onSignedOut={() => { forgetToken(); setToken(null); setProblem('Your session ended. Sign in again.'); }} />
                    : (
                        <div className="mx-auto max-w-[420px] rounded-xl border border-line bg-surface p-7">
                            <h1 className="text-2xl font-extrabold">Staff sign-in</h1>
                            <p className="mt-2 text-muted">For NalamDesk staff who check clinics before they show on NalamBook.</p>
                            <button type="button" className="btn btn-primary mt-5 w-full" onClick={() => { setProblem(null); startSignIn().catch(() => setProblem('The sign-in page did not open. Try again.')); }}>
                                Continue to sign in
                            </button>
                        </div>
                    )}
            </main>
        </div>
    );
}

function Console({ token, onSignedOut }: { token: string; onSignedOut: () => void }) {
    const places = usePlaces();
    const [tab, setTab] = useState<Tab>('listing');
    const [queue, setQueue] = useState<Entry[] | null>(null);
    const [published, setPublished] = useState<Listing[] | null>(null);
    const [picked, setPicked] = useState<string | null>(null);
    const [filter, setFilter] = useState('');
    const [problem, setProblem] = useState<string | null>(null);

    const call = useCallback<Call>(async (path, method, data) => {
        try {
            return await reviewRequest(path, token, method, data);
        } catch (error) {
            if (error instanceof ApiError && error.status === 401) onSignedOut();
            throw error;
        }
    }, [token]);

    const load = useCallback(() => {
        setProblem(null);
        const failed = () => setProblem('The list did not load. Try again.');
        call<{ entries: Entry[] }>('/queue').then((r) => setQueue(r.entries)).catch(failed);
        call<{ listings: Listing[] }>('/listings/all').then((r) => setPublished(r.listings)).catch(failed);
    }, [call]);
    useEffect(load, [load]);

    /** Runs a change, then reads the lists again. */
    const act = async (change: () => Promise<unknown>) => {
        setProblem(null);
        try {
            await change();
            setPicked(null);
            load();
        } catch {
            setProblem('That did not save. Check the details and try again.');
        }
    };

    const count = (kind: Tab) => queue?.filter((e) => e.item.kind === kind).length ?? 0;
    const rows: { id: string; title: string; sub: string; at?: number }[] = tab === 'published'
        ? (published ?? []).filter((l) => `${l.name} ${l.address}`.toLowerCase().includes(filter.toLowerCase())).map((l) => ({ id: l.id, title: l.name, sub: l.address }))
        : (queue ?? []).filter((e) => e.item.kind === tab).map((e) => ('alike' in e
            ? { id: e.item.id, title: e.item.name, sub: e.item.address, at: e.item.sentAt }
            : { id: e.item.id, title: e.listing?.name ?? 'No longer listed', sub: e.listing?.address ?? '', at: e.item.sentAt }));
    const current = picked && rows.some((r) => r.id === picked) ? picked : rows[0]?.id;
    const entry = queue?.find((e) => e.item.id === current);
    const listing = published?.find((l) => l.id === current);
    const report = entry?.item.kind === 'report' ? { item: entry.item, listing: (entry as { listing: Listing | null }).listing } : null;
    const claim = entry?.item.kind === 'claim' ? { item: entry.item, listing: (entry as { listing: Listing | null }).listing } : null;

    return (
        <div className="flex flex-col gap-5">
            <h1 className="text-[1.75rem] font-extrabold">Review clinics</h1>
            <div role="tablist" className="flex gap-6 overflow-x-auto border-b border-line">
                {TABS.map(([key, label]) => (
                    <button key={key} type="button" role="tab" aria-selected={tab === key} onClick={() => { setTab(key); setPicked(null); }}
                        className="min-h-[46px] cursor-pointer whitespace-nowrap font-semibold text-muted aria-selected:text-ink aria-selected:shadow-[inset_0_-3px_0_var(--color-ink)]">
                        {label}{key !== 'published' && count(key) > 0 ? ` ${count(key)}` : ''}
                    </button>
                ))}
            </div>
            {problem && <p role="alert" className="rounded-[10px] bg-danger-wash px-4 py-3 text-danger">{problem}</p>}
            {queue === null ? <p role="status" className="text-muted">Loading…</p> : (
                <div className="flex flex-wrap items-start gap-5">
                    <div className="max-w-[380px] flex-1 basis-[300px] max-md:max-w-full">
                        {tab === 'published' && <div className="mb-3"><Field label="Find a published clinic" type="search" value={filter} onChange={(e) => setFilter(e.target.value)} /></div>}
                        {rows.length === 0
                            ? <p className="rounded-xl border border-line bg-surface p-5 text-muted">Nothing here.</p>
                            : (
                                <ul className="max-h-[70vh] overflow-y-auto rounded-xl border border-line bg-surface">
                                    {rows.map((row) => (
                                        <li key={row.id} className="border-t border-line first:border-t-0">
                                            <button type="button" aria-current={row.id === current} onClick={() => setPicked(row.id)}
                                                className="flex w-full cursor-pointer justify-between gap-3 px-5 py-4 text-left aria-[current=true]:bg-brand-wash">
                                                <span><strong className="font-semibold">{row.title}</strong><span className="block text-body">{row.sub}</span></span>
                                                {row.at && <span className="whitespace-nowrap text-sm text-muted">{when(row.at)}</span>}
                                            </button>
                                        </li>
                                    ))}
                                </ul>
                            )}
                    </div>
                    <div className="min-w-0 flex-[999] basis-[560px]">
                        {tab === 'published' && listing && (
                            <Editor key={listing.id} places={places} listing={listing} call={call} act={act} removeLabel="Take down" saveLabel="Save changes" />
                        )}
                        {tab !== 'published' && entry && 'alike' in entry && (
                            <Editor key={entry.item.id} places={places} listing={entry.item} call={call} act={act} removeLabel="Reject" saveLabel="Publish">
                                {entry.alike.length > 0 && (
                                    <div className="rounded-[10px] bg-wait-wash px-4 py-3 text-wait">
                                        <strong className="font-semibold">May already be listed</strong>
                                        {entry.alike.map((a) => <p key={a.id}>{a.name}, {a.address}, {a.phone}</p>)}
                                    </div>
                                )}
                                {entry.item.sender && (
                                    <p className="text-muted">Sent {when(entry.item.sentAt)} by {entry.item.sender.worksThere ? 'someone who works there' : 'a visitor'}, {entry.item.sender.phone}</p>
                                )}
                            </Editor>
                        )}
                        {tab === 'report' && report && (
                            <Card title={report.listing?.name ?? 'No longer listed'}
                                actions={<button type="button" className="btn btn-primary" onClick={() => void act(() => call(`/entries/${report.item.id}/close`, 'POST', {}))}>Mark as done</button>}>
                                <p className="font-semibold">{REASONS.find(([r]) => r === report.item.reason)?.[1]}</p>
                                {report.item.note && <p>It should say: {report.item.note}</p>}
                                {report.listing && <p className="text-muted">Shows now: {report.listing.phone}, {report.listing.address}</p>}
                                <p className="text-muted">Correct or take down the clinic under Published, then mark this as done.</p>
                            </Card>
                        )}
                        {tab === 'claim' && claim && (
                            <Card title={claim.listing?.name ?? 'No longer listed'}
                                actions={<>
                                    <button type="button" className="btn btn-outline" onClick={() => void act(() => call(`/entries/${claim.item.id}/close`, 'POST', { confirmed: false }))}>Not confirmed</button>
                                    <button type="button" className="btn btn-primary" onClick={() => void act(() => call(`/entries/${claim.item.id}/close`, 'POST', { confirmed: true }))}>Confirmed on the call</button>
                                </>}>
                                <p className="font-semibold">{claim.item.name}, {claim.item.role}</p>
                                <p>Their number: {claim.item.phone}</p>
                                {claim.listing && <p>Call the clinic on <a className="link" href={`tel:${claim.listing.phone.replace(/[^+\d]/g, '')}`}>{claim.listing.phone}</a> to confirm.</p>}
                            </Card>
                        )}
                    </div>
                </div>
            )}
        </div>
    );
}

function Card({ title, actions, children }: { title: string; actions: ReactNode; children: ReactNode }) {
    return (
        <section className="overflow-hidden rounded-xl border border-line bg-surface">
            <div className="flex flex-col gap-4 p-6"><h2 className="text-2xl font-bold">{title}</h2>{children}</div>
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line bg-ground px-6 py-4">{actions}</div>
        </section>
    );
}

function Editor({ listing, places, call, act, removeLabel, saveLabel, children }: {
    listing: Listing; places: State[]; call: Call; act: (change: () => Promise<unknown>) => Promise<void>;
    removeLabel: string; saveLabel: string; children?: ReactNode;
}) {
    const [form, setForm] = useState<NewListing>({
        name: listing.name, specialty: listing.specialty, address: listing.address, phone: listing.phone, pin: listing.pin ?? '',
        state: listing.state, district: listing.district, taluk: listing.taluk
    });
    const [removing, setRemoving] = useState(false);
    const set = (change: Partial<NewListing>) => setForm({ ...form, ...change });
    const specialties = SPECIALTIES.includes(form.specialty) ? SPECIALTIES : [form.specialty, ...SPECIALTIES];
    const path = `/listings/${listing.id}`;
    return (
        <Card title={listing.name}
            actions={<>
                <button type="button" className="btn text-danger" onClick={() => (removing ? void act(() => call(path, 'DELETE')) : setRemoving(true))}>
                    {removing ? `${removeLabel}: press again` : removeLabel}
                </button>
                <button type="button" className="btn btn-primary" disabled={!form.district} onClick={() => void act(() => call(path, 'PUT', form))}>{saveLabel}</button>
            </>}>
            <div className="flex flex-wrap gap-2">
                <a className="btn btn-outline" href={`tel:${form.phone.replace(/[^+\d]/g, '')}`}>Call</a>
                <a className="btn btn-outline" href={mapLink({ ...listing, ...form })} target="_blank" rel="noopener noreferrer">Look up on a map</a>
            </div>
            {children}
            <div className="grid gap-4 md:grid-cols-2">
                <Field label="Clinic name" value={form.name} onChange={(e) => set({ name: e.target.value })} />
                <Select label="Speciality" value={form.specialty} onChange={(specialty) => set({ specialty })}>
                    {specialties.map((s) => <option key={s} value={s}>{s}</option>)}
                </Select>
                <Field label="Address" value={form.address} onChange={(e) => set({ address: e.target.value })} />
                <Field label="PIN code" value={form.pin} onChange={(e) => set({ pin: e.target.value })} />
                <AreaSelects places={places} area={form} onChange={(area) => set({ state: area.state ?? 0, district: area.district ?? 0, taluk: area.taluk })} />
                <Field label="Clinic phone" value={form.phone} onChange={(e) => set({ phone: e.target.value })} />
            </div>
            {!form.district && <p className="text-danger">Choose the district before saving.</p>}
        </Card>
    );
}
