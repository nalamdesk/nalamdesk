import { useEffect, useRef, useState, type FormEvent } from 'react';
import { logIn, loginOptions, logInWithGoogle, requestCode, spacedNumber, type CodeChannel, type LoginOptions } from '../lib/account';
import { ApiError } from '../lib/api';
import { indianMobile } from '../lib/booking';
import { googleButton } from '../lib/google';
import { savedVisits } from '../lib/visits';
import { navigate, onLinkClick } from '../navigation';
import { Field, MobileField } from './Form';

const RESEND_SECONDS = 30;

const FAILED: Record<string, string> = {
    bad_number: 'Enter a 10 digit mobile number.',
    wait: 'A code was just sent. Wait a moment before asking again.',
    too_many_codes: 'Too many codes were asked for today. Try again tomorrow.',
    sms_unavailable: 'We could not send the code. Try again in a little while.',
    wrong_code: 'That code is not right. Check the message.',
    code_expired: 'That code no longer works. Ask for a new one.',
    google_refused: 'Google sign-in did not work. Try again.',
    too_many_signins: 'Too many sign-ins from this network today. Try again tomorrow.'
};
const failure = (error: unknown) => (error instanceof ApiError && FAILED[error.code]) || 'It did not go through. Try again.';

export function LoginPage() {
    const [input, setInput] = useState('');
    const [number, setNumber] = useState<string | null>(null);
    const [code, setCode] = useState('');
    const [channel, setChannel] = useState<CodeChannel>('sms');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [wait, setWait] = useState(0);

    // null while asking; {} when login is not offered or could not be checked.
    const [options, setOptions] = useState<LoginOptions | null>(null);
    const google = useRef<HTMLDivElement>(null);

    useEffect(() => {
        document.title = 'Log in · NalamBook';
        loginOptions().then(setOptions, () => setOptions({}));
    }, []);
    const clientId = options?.google;
    const nonce = options?.nonce ?? '';
    useEffect(() => {
        if (!clientId || number || !google.current) return;
        googleButton(google.current, clientId, nonce, (credential) => {
            setError(null);
            logInWithGoogle(credential, savedVisits().map((visit) => visit.ref)).then(() => navigate('/visits'), (caught) => setError(failure(caught)));
        }).catch(() => setError('Google sign-in did not load. Check your connection and open this page again.'));
    }, [clientId, nonce, number]);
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
        setChannel(await requestCode(to));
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
        const privacy = <a href="/privacy" onClick={onLinkClick('/privacy')} className="link">Privacy</a>;
        return (
            <div className={page}>
                <div>
                    <h1 className="text-[2rem] font-extrabold leading-tight">Log in</h1>
                    <p className="mt-1 text-body">See your visits on any phone. You can book without it.</p>
                </div>
                {options && !options.google && !options.phone && <p className="text-muted">Login isn’t available right now.</p>}
                {clientId && (
                    <>
                        <div ref={google} className="min-h-[44px]" />
                        {!options.phone && (
                            <>
                                <p className="text-[0.9375rem] text-muted">
                                    We’ll keep the clinic, time and status of visits booked while you are logged in, until you delete them. Never the patient’s name or reason. {privacy}
                                </p>
                                {error && <p role="alert" className="text-danger">{error}</p>}
                            </>
                        )}
                    </>
                )}
                {options?.phone && (
                    <form onSubmit={submitNumber} noValidate className="flex flex-col gap-6">
                        <MobileField label="Mobile number" value={input} onChange={setInput} error={error ?? undefined} />
                        <p className="text-[0.9375rem] text-muted">
                            We’ll keep the clinic, time and status of your visits until you delete them. Never the patient’s name or reason. {privacy}
                        </p>
                        <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? 'Sending…' : 'Send the code'}</button>
                    </form>
                )}
            </div>
        );
    }
    return (
        <form onSubmit={submitCode} noValidate className={page}>
            <div>
                <h1 className="text-[2rem] font-extrabold leading-tight">Enter the code</h1>
                <p className="mt-1 text-body">
                    Sent {channel === 'whatsapp' ? 'on WhatsApp' : 'by SMS'} to +91 {spacedNumber(number)}.{' '}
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
