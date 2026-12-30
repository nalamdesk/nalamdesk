import { useEffect, useState, type FormEvent } from 'react';
import { indianMobile, logIn, requestCode, spacedNumber } from '../lib/account';
import { ApiError } from '../lib/api';
import { savedVisits } from '../lib/visits';
import { navigate, onLinkClick } from '../navigation';
import { Field } from './Form';

const RESEND_SECONDS = 30;

/** The ten digits after the fixed +91. A pasted or autofilled +91 or leading 0 is dropped. */
function tenDigits(value: string): string {
    const digits = value.replace(/\D/g, '');
    if (value.trim().startsWith('+91') || (digits.length === 12 && digits.startsWith('91'))) return digits.slice(2, 12);
    return digits.replace(/^0/, '').slice(0, 10);
}

const FAILED: Record<string, string> = {
    bad_number: 'Enter a 10 digit mobile number.',
    wait: 'A code was just sent. Wait a moment before asking again.',
    too_many_codes: 'Too many codes were asked for today. Try again tomorrow.',
    sms_unavailable: 'We could not send the SMS. Try again in a little while.',
    wrong_code: 'That code is not right. Check the SMS.',
    code_expired: 'That code no longer works. Ask for a new one.'
};
const failure = (error: unknown) => (error instanceof ApiError && FAILED[error.code]) || 'It did not go through. Try again.';

export function LoginPage() {
    const [input, setInput] = useState('');
    const [number, setNumber] = useState<string | null>(null);
    const [code, setCode] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [wait, setWait] = useState(0);

    useEffect(() => {
        document.title = 'Log in · NalamBook';
    }, []);
    useEffect(() => {
        if (wait <= 0) return;
        const timer = setTimeout(() => setWait(wait - 1), 1000);
        return () => clearTimeout(timer);
    }, [wait]);

    const run = async (work: () => Promise<void>) => {
        if (busy) return;
        setBusy(true);
        setError(null);
        try {
            await work();
        } catch (caught) {
            setError(failure(caught));
        } finally {
            setBusy(false);
        }
    };

    const sendCode = (to: string) => run(async () => {
        await requestCode(to);
        setNumber(to);
        setCode('');
        setWait(RESEND_SECONDS);
    });

    const submitNumber = (event: FormEvent) => {
        event.preventDefault();
        const to = indianMobile(input);
        if (to) void sendCode(to);
        else setError(FAILED.bad_number!);
    };

    const submitCode = (event: FormEvent) => {
        event.preventDefault();
        if (code.length !== 6) {
            setError('The code has 6 digits.');
            return;
        }
        void run(async () => {
            await logIn(number!, code, savedVisits().map((visit) => visit.ref));
            navigate('/visits');
        });
    };

    const page = 'mx-auto flex w-full max-w-[560px] flex-col gap-6 px-5 py-4 md:py-12';
    if (!number) {
        return (
            <form onSubmit={submitNumber} noValidate className={page}>
                <div>
                    <h1 className="text-[2rem] font-extrabold leading-tight">Log in</h1>
                    <p className="mt-1 text-body">We’ll send a code by SMS.</p>
                </div>
                <Field label="Mobile number" lead="+91" hint="Indian mobile numbers only, for now." type="tel" inputMode="numeric" autoComplete="tel-national" value={input}
                    onChange={(e) => setInput(tenDigits(e.target.value))} error={error ?? undefined} />
                <p className="text-[0.9375rem] text-muted">
                    We’ll keep the clinic, time and status of visits booked with this number until you delete them. Never the patient’s name or reason.{' '}
                    <a href="/privacy" onClick={onLinkClick('/privacy')} className="link">Privacy</a>
                </p>
                <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? 'Sending…' : 'Send the code'}</button>
            </form>
        );
    }
    return (
        <form onSubmit={submitCode} noValidate className={page}>
            <div>
                <h1 className="text-[2rem] font-extrabold leading-tight">Enter the code</h1>
                <p className="mt-1 text-body">
                    Sent to +91 {spacedNumber(number)}.{' '}
                    <button type="button" className="link min-h-[44px] cursor-pointer" onClick={() => { setNumber(null); setError(null); }}>Change</button>
                </p>
            </div>
            <Field label="6 digit code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} autoFocus value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} error={error ?? undefined} />
            {wait > 0
                ? <p className="text-muted">Send it again in 0:{String(wait).padStart(2, '0')}</p>
                : <button type="button" className="link min-h-[44px] cursor-pointer self-start" disabled={busy} onClick={() => void sendCode(number)}>Send it again</button>}
            <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? 'Checking…' : 'Log in'}</button>
        </form>
    );
}
