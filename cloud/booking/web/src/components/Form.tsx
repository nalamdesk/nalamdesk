import { useId, type InputHTMLAttributes, type ReactNode } from 'react';
import { mobileDigits } from '../lib/booking';
import { districtIn, stateIn, type Area, type State } from '../lib/places';

export function Field({ label, hint, error, ...input }: { label: string; hint?: string; error?: string } & InputHTMLAttributes<HTMLInputElement>) {
    const id = useId();
    return (
        <div className="min-w-0">
            <label htmlFor={id} className="label">{label}</label>
            {hint && <p id={`${id}-hint`} className="-mt-0.5 mb-1.5 text-[0.9375rem] text-muted">{hint}</p>}
            <input id={id} className="field" aria-invalid={!!error} aria-describedby={[hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(' ') || undefined} {...input} />
            {error && <p id={`${id}-error`} className="mt-1 text-[0.9375rem] text-danger">{error}</p>}
        </div>
    );
}

/** A mobile number beside a fixed +91: ten digits, India only for now. */
export function MobileField({ label, value, onChange, hint, error }: {
    label: string; value: string; onChange: (digits: string) => void; hint?: string; error?: string;
}) {
    const id = useId();
    return (
        <div className="min-w-0">
            <label htmlFor={id} className="label">{label}</label>
            <div className="flex">
                <span aria-hidden="true" className="flex items-center rounded-l-[10px] border border-r-0 border-control bg-band px-3.5 text-[1.0625rem] font-semibold">+91</span>
                <input id={id} className="field min-w-0 rounded-l-none tabular-nums" type="tel" inputMode="numeric" autoComplete="tel-national" value={value}
                    onChange={(event) => onChange(mobileDigits(event.target.value))} aria-invalid={!!error} aria-describedby={[`${id}-hint`, error && `${id}-error`].filter(Boolean).join(' ')} />
            </div>
            <p id={`${id}-hint`} className="mt-1 text-[0.9375rem] text-muted">10 digits, India (+91) only for now.{hint && ` ${hint}`}</p>
            {error && <p id={`${id}-error`} role="alert" className="mt-1 text-[0.9375rem] text-danger">{error}</p>}
        </div>
    );
}

export function Select({ label, value, onChange, children, error }: { label: string; value: string | number; onChange: (value: string) => void; children: ReactNode; error?: string }) {
    const id = useId();
    return (
        <div className="min-w-0">
            <label htmlFor={id} className="label">{label}</label>
            <select id={id} className="field" value={value} aria-invalid={!!error} onChange={(event) => onChange(event.target.value)}>{children}</select>
            {error && <p className="mt-1 text-[0.9375rem] text-danger">{error}</p>}
        </div>
    );
}

/** State, district and taluk, each narrowing the next. `any` offers "Any …" for filtering. */
export function AreaSelects({ places, area, onChange, any = false, errors = {} }: {
    places: State[]; area: Area; onChange: (area: Area) => void; any?: boolean; errors?: { state?: string; district?: string };
}) {
    const districts = stateIn(places, area.state)?.[2] ?? [];
    const taluks = districtIn(places, area)?.[2] ?? [];
    const first = (word: string) => <option value="">{any ? `Any ${word}` : `Choose a ${word}`}</option>;
    return (
        <>
            <Select label="State" value={area.state ?? ''} error={errors.state} onChange={(v) => onChange({ state: Number(v) || undefined })}>
                {first('state')}
                {places.map(([code, name]) => <option key={code} value={code}>{name}</option>)}
            </Select>
            <Select label="District" value={area.district ?? ''} error={errors.district} onChange={(v) => onChange({ state: area.state, district: Number(v) || undefined })}>
                {first('district')}
                {districts.map(([code, name]) => <option key={code} value={code}>{name}</option>)}
            </Select>
            <Select label="Taluk" value={area.taluk ?? ''} onChange={(v) => onChange({ ...area, taluk: Number(v) || undefined })}>
                {first('taluk')}
                {taluks.map(([code, name]) => <option key={code} value={code}>{name}</option>)}
            </Select>
        </>
    );
}

export function Radios<T extends string>({ legend, options, value, onChange, inline = false }: {
    legend: string; options: [T, string][]; value: T | null; onChange: (value: T) => void; inline?: boolean;
}) {
    const name = useId();
    return (
        <fieldset className={inline ? 'grid grid-cols-2 gap-2.5' : 'flex flex-col gap-2.5'}>
            <legend className="label">{legend}</legend>
            {options.map(([option, text]) => (
                <label key={option} className="flex min-h-[52px] cursor-pointer items-center gap-3 rounded-[10px] border border-edge px-3.5 py-2.5 font-medium has-checked:border-brand has-checked:bg-brand-wash">
                    <input type="radio" name={name} className="size-5 shrink-0 accent-brand" checked={value === option} onChange={() => onChange(option)} />
                    {text}
                </label>
            ))}
        </fieldset>
    );
}

/** What a failed send means to the person who pressed the button. */
export function sendError(code: string): string {
    if (code === 'too_many_today') return 'Too many were sent from here today. Try again tomorrow.';
    if (code === 'offline') return 'You seem to be offline. Try again when you are connected.';
    return 'That did not send. Try again.';
}
