import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';

const listing = {
    id: 'l1', name: 'Sri Lakshmi Clinic', specialty: 'Children', address: '12 Trichy Road, Sulur', phone: '0422 555 0199', pin: '641402',
    state: 33, district: 569, taluk: 5896, claimed: false, checkedAt: Date.now()
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

let calls: { url: string; method: string; headers: Headers; body: any }[];
let directory: () => Response;
let queue: unknown[];

beforeEach(() => {
    window.history.replaceState(null, '', '/');
    localStorage.clear();
    sessionStorage.clear();
    calls = [];
    queue = [];
    directory = () => json({ listings: [listing], more: false });
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
        calls.push({ url, method: init.method ?? 'GET', headers: new Headers(init.headers), body: init.body ? JSON.parse(String(init.body)) : null });
        if (url === '/api/clinics') return json({ clinics: [] });
        if (url.startsWith('/api/directory/')) return directory();
        if (url === '/api/listings/l1') return json({ listing });
        if (url === '/api/listings' || url.startsWith('/api/listings/l1/')) return json({ ok: true }, 201);
        if (url === '/api/review/queue') return json({ entries: queue });
        if (url === '/api/review/listings/all') return json({ listings: [listing] });
        if (url.startsWith('/api/review/')) return json({ ok: true });
        return json({ error: 'unknown_listing' }, 404);
    }));
});

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
});

const open = (path: string) => {
    window.history.replaceState(null, '', path);
    render(<App />);
};
const sent = (url: string) => calls.find((c) => c.url === url && c.method !== 'GET');

describe('the directory', () => {
    it('shows a listed clinic with its phone number, and keeps the chosen place', async () => {
        const user = userEvent.setup();
        open('/');
        expect((await screen.findByRole('link', { name: 'Sri Lakshmi Clinic' })).getAttribute('href')).toBe('/clinic/l1');
        expect(screen.getByRole('link', { name: '0422 555 0199' }).getAttribute('href')).toBe('tel:04225550199');
        await user.click(screen.getByRole('button', { name: /Change/ }));
        await user.type(screen.getByLabelText('PIN code'), '641002');
        await vi.waitFor(() => expect((screen.getByLabelText('District') as HTMLSelectElement).value).toBe('569'));
        await user.click(screen.getByRole('button', { name: 'Show clinics' }));
        expect(await screen.findByRole('heading', { name: 'Clinics in Coimbatore district' })).toBeTruthy();
        expect(calls.some((c) => c.url === '/api/directory/d569')).toBe(true);
        expect(localStorage.getItem('nalambook.area')).toContain('569');
    });

    it('still shows the page when the directory cannot be read', async () => {
        directory = () => json({ error: 'server_error' }, 500);
        open('/');
        expect(await screen.findByText(/Some clinics did not load/)).toBeTruthy();
    });

    it('says a removed clinic is no longer listed', async () => {
        open('/clinic/gone');
        expect(await screen.findByRole('heading', { name: 'This clinic is no longer listed' })).toBeTruthy();
    });
});

describe('a listed clinic', () => {
    it('takes a claim after checking the number', async () => {
        const user = userEvent.setup();
        open('/clinic/l1');
        await user.click(await screen.findByRole('link', { name: /Is this your clinic/ }));
        await user.type(await screen.findByLabelText('Your name'), 'Dr. Meena');
        await user.type(screen.getByLabelText('Your mobile number'), '12345');
        await user.click(screen.getByRole('button', { name: 'Ask for the call' }));
        expect(screen.getByText('Enter a 10 digit mobile number.')).toBeTruthy();
        expect(sent('/api/listings/l1/claim')).toBeUndefined();
        await user.clear(screen.getByLabelText('Your mobile number'));
        await user.type(screen.getByLabelText('Your mobile number'), '98765 43210');
        await user.click(screen.getByRole('button', { name: 'Ask for the call' }));
        expect(await screen.findByRole('heading', { name: 'Thank you' })).toBeTruthy();
        expect(sent('/api/listings/l1/claim')!.body).toEqual({ name: 'Dr. Meena', role: 'Doctor', phone: '98765 43210' });
        expect(sent('/api/listings/l1/claim')!.headers.get('x-amz-content-sha256')).toMatch(/^[0-9a-f]{64}$/);
    });

    it('takes a report of a mistake', async () => {
        const user = userEvent.setup();
        open('/clinic/l1/report');
        await user.click(await screen.findByRole('radio', { name: 'The phone number is wrong' }));
        await user.type(screen.getByLabelText('What should it say? (optional)'), '0422 555 0100');
        await user.click(screen.getByRole('button', { name: 'Send' }));
        expect(await screen.findByRole('heading', { name: 'Thank you' })).toBeTruthy();
        expect(sent('/api/listings/l1/report')!.body).toEqual({ reason: 'phone', note: '0422 555 0100' });
    });
});

describe('listing a clinic', () => {
    it('asks for what is missing, then sends the clinic for checking', async () => {
        const user = userEvent.setup();
        open('/clinic/add');
        await user.click(await screen.findByRole('button', { name: 'Send for checking' }));
        expect(screen.getByText('Enter the clinic’s name.')).toBeTruthy();
        expect(sent('/api/listings')).toBeUndefined();
        await user.click(screen.getByRole('radio', { name: 'Yes' }));
        await user.type(screen.getByLabelText('Clinic name'), 'Anbu Clinic');
        await user.type(screen.getByLabelText('Address'), '4 Avinashi Road');
        await user.type(screen.getByLabelText('PIN code'), '641002');
        await vi.waitFor(() => expect((screen.getByLabelText('District') as HTMLSelectElement).value).toBe('569'));
        await user.type(screen.getByLabelText('Clinic phone'), '0422 555 0111');
        await user.type(screen.getByLabelText('Your mobile number'), '9876543210');
        await user.click(screen.getByRole('button', { name: 'Send for checking' }));
        expect(await screen.findByRole('heading', { name: 'Thank you. We’ll check it soon.' })).toBeTruthy();
        expect(sent('/api/listings')!.body).toMatchObject({ name: 'Anbu Clinic', state: 33, district: 569, taluk: 5898, senderPhone: '9876543210', worksThere: true });
    });

    it('drops the area a PIN filled in when the PIN changes to one we do not know', async () => {
        const user = userEvent.setup();
        open('/clinic/add');
        const pin = await screen.findByLabelText('PIN code');
        await user.type(pin, '641002');
        const district = () => (screen.getByLabelText('District') as HTMLSelectElement).value;
        await vi.waitFor(() => expect(district()).toBe('569'));
        await user.clear(pin);
        await user.type(pin, '999999');
        await vi.waitFor(() => expect(district()).toBe(''));
    });
});

describe('the review page', () => {
    it('shows nothing but sign-in to someone who is not signed in', async () => {
        open('/review');
        expect(await screen.findByRole('button', { name: 'Continue to sign in' })).toBeTruthy();
        expect(calls).toHaveLength(0);
    });

    it('publishes a clinic that was sent in, with the edits made', async () => {
        const user = userEvent.setup();
        sessionStorage.setItem('nalambook.review', JSON.stringify({ token: 't0', expires: Date.now() + 60_000 }));
        queue = [{ item: { ...listing, id: 'n1', kind: 'listing', name: 'Anbu Clinic', sentAt: Date.now(), sender: { phone: '9876543210', worksThere: true } }, alike: [] }];
        open('/review');
        const name = await screen.findByLabelText('Clinic name');
        expect(screen.getByText(/by someone who works there, 9876543210/)).toBeTruthy();
        await user.clear(name);
        await user.type(name, 'Anbu Child Clinic');
        await user.click(screen.getByRole('button', { name: 'Publish' }));
        await vi.waitFor(() => expect(sent('/api/review/listings/n1')).toBeTruthy());
        expect(sent('/api/review/listings/n1')!.body).toMatchObject({ name: 'Anbu Child Clinic', district: 569 });
        expect(sent('/api/review/listings/n1')!.headers.get('x-ops-token')).toBe('t0');
    });

    it('rejects only on the second press, and approves a claim', async () => {
        const user = userEvent.setup();
        sessionStorage.setItem('nalambook.review', JSON.stringify({ token: 't0', expires: Date.now() + 60_000 }));
        queue = [
            { item: { ...listing, id: 'n1', kind: 'listing', sentAt: Date.now() }, alike: [listing] },
            { item: { id: 'c1', kind: 'claim', name: 'Dr. Meena', role: 'Doctor', phone: '9876543210', sentAt: Date.now() }, listing }
        ];
        open('/review');
        expect(await screen.findByText('May already be listed')).toBeTruthy();
        await user.click(screen.getByRole('button', { name: 'Reject' }));
        expect(sent('/api/review/listings/n1')).toBeUndefined();
        await user.click(screen.getByRole('tab', { name: 'Claims 1' }));
        const panel = screen.getByRole('button', { name: 'Confirmed on the call' });
        expect(within(document.body).getByRole('link', { name: '0422 555 0199' })).toBeTruthy();
        await user.click(panel);
        await vi.waitFor(() => expect(sent('/api/review/entries/c1/close')).toBeTruthy());
        expect(sent('/api/review/entries/c1/close')!.body).toEqual({ confirmed: true });
    });
});
