import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError, post, type NewListing } from '../lib/api';
import { districtIn, talukIn, usePinLookup, usePlaces, type Area } from '../lib/places';
import { SPECIALTIES } from '../lib/specialties';
import { onLinkClick } from '../navigation';
import { AreaSelects, Field, isMobile, Radios, Select, sendError } from './Form';
import { Icon } from './Icon';

export function Steps({ steps }: { steps: [title: string, text: string, done?: boolean][] }) {
    return (
        <ol className="flex flex-col gap-5">
            {steps.map(([title, text, done]) => (
                <li key={title} className="flex gap-3.5">
                    <span className={`grid size-7 shrink-0 place-items-center rounded-full ${done ? 'bg-brand text-white' : 'border-2 border-control'}`}>
                        {done && <><Icon name="check" className="size-4" /><span className="sr-only">Done: </span></>}
                    </span>
                    <span className="leading-snug"><strong className="font-semibold">{title}</strong><span className="block text-muted">{text}</span></span>
                </li>
            ))}
        </ol>
    );
}

type Errors = Partial<Record<'name' | 'address' | 'phone' | 'state' | 'district' | 'pin' | 'mobile' | 'works', string>>;

export function AddClinicPage() {
    const places = usePlaces();
    const [name, setName] = useState('');
    const [specialty, setSpecialty] = useState(SPECIALTIES[0]!);
    const [address, setAddress] = useState('');
    const [pin, setPin] = useState('');
    const [area, setArea] = useState<Area>({});
    const [phone, setPhone] = useState('');
    const [mobile, setMobile] = useState('');
    const [works, setWorks] = useState<'yes' | 'no' | null>(null);
    const [errors, setErrors] = useState<Errors>({});
    const [sending, setSending] = useState(false);
    const [failed, setFailed] = useState<string | null>(null);
    const [sent, setSent] = useState<NewListing | null>(null);

    useEffect(() => {
        document.title = 'List a clinic · NalamBook';
    }, []);

    const pins = usePinLookup();
    const fromPin = useRef(false);
    const typePin = (value: string) => {
        const next = value.replace(/\D/g, '');
        setPin(next);
        pins.lookup(next, (found) => {
            // An unknown PIN must not keep the area an earlier one filled in.
            if (found || fromPin.current) setArea(found ?? {});
            fromPin.current = !!found;
        });
    };
    const chooseArea = (next: Area) => {
        pins.cancel();
        fromPin.current = false;
        setArea(next);
    };

    const submit = async (event: FormEvent) => {
        event.preventDefault();
        const found: Errors = {};
        if (!name.trim()) found.name = 'Enter the clinic’s name.';
        if (!address.trim()) found.address = 'Enter the address.';
        if (!/^[+]?[0-9 ()-]{6,20}$/.test(phone.trim())) found.phone = 'Enter the clinic’s phone number.';
        if (!area.state) found.state = 'Choose the state.';
        if (!area.district) found.district = 'Choose the district.';
        if (pin && !/^[1-9]\d{5}$/.test(pin)) found.pin = 'A PIN code has 6 digits.';
        if (!isMobile(mobile)) found.mobile = 'Enter a 10 digit mobile number.';
        if (!works) found.works = 'Choose yes or no.';
        setErrors(found);
        if (Object.keys(found).length || sending) return;
        const listing: NewListing = {
            name: name.trim(), specialty, address: address.trim(), phone: phone.trim(), pin, state: area.state!, district: area.district!, taluk: area.taluk
        };
        setSending(true);
        setFailed(null);
        try {
            await post('/api/listings', { ...listing, senderPhone: mobile, worksThere: works === 'yes' });
            setSent(listing);
            window.scrollTo?.({ top: 0 });
        } catch (error) {
            setFailed(sendError(error instanceof ApiError ? error.code : ''));
        } finally {
            setSending(false);
        }
    };

    if (sent) {
        const town = talukIn(places, sent)?.[1] ?? districtIn(places, sent)?.[1] ?? 'your area';
        return (
            <div className="mx-auto flex w-full max-w-[480px] flex-col gap-7 px-5 py-8">
                <h1 className="text-[2rem] font-extrabold leading-tight">Thank you. We’ll check it soon.</h1>
                <Steps steps={[
                    [`${sent.name} sent`, sent.address, true],
                    ['We check the details', 'The address and phone number'],
                    ['It shows on NalamBook', `Anyone searching in ${town} can find it`]
                ]} />
                <a href="/" onClick={onLinkClick('/')} className="btn btn-outline">Back to clinics</a>
            </div>
        );
    }

    return (
        <div className="mx-auto flex w-full max-w-[1120px] flex-wrap items-start gap-x-20 gap-y-10 px-5 py-4 md:px-6 md:py-12">
            <form onSubmit={submit} noValidate className="flex min-w-0 max-w-[680px] flex-[999] basis-[520px] flex-col gap-5">
                <div>
                    <h1 className="text-[2rem] font-extrabold leading-tight md:text-[2.375rem]">List a clinic</h1>
                    <p className="mt-1.5 text-body">Your own, or one you go to. It’s free, and we check every clinic before it shows.</p>
                </div>
                <div className="max-w-[340px]">
                    <Radios inline legend="Do you work at this clinic?" options={[['yes', 'Yes'], ['no', 'No']]} value={works} onChange={setWorks} />
                    {errors.works && <p className="mt-1 text-[0.9375rem] text-danger">{errors.works}</p>}
                </div>
                <div className="grid gap-5 md:grid-cols-2">
                    <Field label="Clinic name" maxLength={80} value={name} error={errors.name} onChange={(e) => setName(e.target.value)} />
                    <Select label="Speciality" value={specialty} onChange={setSpecialty}>
                        {SPECIALTIES.map((s) => <option key={s} value={s}>{s}</option>)}
                    </Select>
                </div>
                <Field label="Address" maxLength={200} autoComplete="street-address" value={address} error={errors.address} onChange={(e) => setAddress(e.target.value)} />
                <div className="grid gap-5 md:grid-cols-2">
                    <Field label="PIN code" hint="Fills in the area below." inputMode="numeric" maxLength={6} value={pin} error={errors.pin} onChange={(e) => typePin(e.target.value)} />
                </div>
                <div className="grid gap-5 md:grid-cols-3">
                    <AreaSelects places={places} area={area} onChange={chooseArea} errors={errors} />
                </div>
                <div className="grid gap-5 md:grid-cols-2 md:items-end">
                    <Field label="Clinic phone" hint="Patients see this." type="tel" maxLength={20} value={phone} error={errors.phone} onChange={(e) => setPhone(e.target.value)} />
                    <Field label="Your mobile number" hint="Never shown." type="tel" autoComplete="tel" maxLength={20} value={mobile} error={errors.mobile} onChange={(e) => setMobile(e.target.value)} />
                </div>
                {failed && <p role="alert" className="rounded-[10px] bg-danger-wash px-4 py-3 text-danger">{failed}</p>}
                <button type="submit" disabled={sending} className="btn btn-primary self-start max-md:self-stretch">{sending ? 'Sending…' : 'Send for checking'}</button>
            </form>
            <aside className="flex max-w-[320px] flex-1 basis-[280px] flex-col gap-5 rounded-2xl border border-line p-7 max-md:hidden">
                <h2 className="text-xl font-bold">What happens next</h2>
                <Steps steps={[
                    ['You send the details', 'It takes a minute'],
                    ['We check the details', 'The address and phone number'],
                    ['It shows on NalamBook', 'With a button to call the clinic']
                ]} />
                <p className="border-t border-line pt-5"><strong className="font-semibold">Take bookings here too</strong><span className="block text-muted">Clinics that use NalamDesk can show their free times.</span></p>
            </aside>
        </div>
    );
}
