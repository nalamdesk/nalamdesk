import { useId, type InputHTMLAttributes, type ReactNode } from 'react';
import { districtIn, stateIn, type Area, type State } from '../lib/places';

export function Field({ label, hint, error, lead, ...input }: { label: string; hint?: string; error?: string; lead?: string } & Omit<InputHTMLAttributes<HTMLInputElement>, 'prefix'>) {
    const id = useId();
    return (
        <div className="min-w-0">
            <label htmlFor={id} className="label">{label}</label>
            {hint && <p id={`${id}-hint`} className="-mt-0.5 mb-1.5 text-[0.9375rem] text-muted">{hint}</p>}
            <div className="flex items-stretch gap-2">
                {lead && <span id={`${id}-lead`} className="flex shrink-0 items-center rounded-[10px] border border-edge px-3.5 font-medium tabular-nums text-muted">{lead}</span>}
                <input id={id} className="field min-w-0 tabular-nums" aria-invalid={!!error} aria-describedby={[lead && `${id}-lead`, hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(' ') || undefined} {...input} />
            </div>
            {error && <p id={`${id}-error`} className="mt-1 text-[0.9375rem] text-danger">{error}</p>}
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

export const MOBILE = /^(\+91|0)?[6-9]\d{9}$/;
export const isMobile = (value: string) => MOBILE.test(value.replace(/[\s()-]/g, ''));
