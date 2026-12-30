import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const kept = [
    { ref: '7K3P9QXA2B4M', clinicName: 'Kovai Child Care', slug: 'kovai', date: '2099-01-02', time: '17:30', status: 'Accepted', requestedAt: Date.now() },
    { ref: '7K3P9QXA2B4N', clinicName: 'Nila Dental', slug: 'nila', date: '2020-11-14', time: '10:00', status: 'Cancelled', requestedAt: 0 }
];

let calls: { url: string; init: RequestInit; body: any }[];
let loggedIn: boolean;
let history: typeof kept;
let offered: boolean;
let offers: { phone?: string; google?: string; nonce?: string };

beforeEach(() => {
    window.history.replaceState(null, '', '/');
    localStorage.clear();
    calls = [];
    loggedIn = false;
    offered = true;
    history = kept;
    offers = { phone: 'whatsapp' };
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
        calls.push({ url, init, body: init.body ? JSON.parse(String(init.body)) : null });
        if (!offered) return json({ error: 'not_found' }, 404);
        if (url === '/api/login/options') return json(offers);
        if (url === '/api/login/google') { loggedIn = true; return json({ loggedIn: true }); }
        if (url === '/api/me') return loggedIn ? json({ visits: history }) : json({ error: 'logged_out' }, 401);
        if (url === '/api/login/code') return json({ sent: true, channel: 'whatsapp' });
        if (url === '/api/login') {
            if (calls.at(-1)!.body.code !== '482913') return json({ error: 'wrong_code' }, 403);
            loggedIn = true;
            return json({ loggedIn: true });
        }
        if (url === '/api/logout' || url === '/api/me/delete') { loggedIn = false; return json({}); }
        return json({ error: 'not_found' }, 404);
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

describe('logging in', () => {
    it('takes a number, then the code, and shows the history', async () => {
        const user = userEvent.setup();
        open('/visits');
        await user.click(await screen.findByRole('link', { name: 'Log in' }));
        await user.type(await screen.findByLabelText('Mobile number'), '12345');
        await user.click(screen.getByRole('button', { name: 'Send the code' }));
        expect(screen.getByText('Enter a 10 digit mobile number.')).toBeTruthy();
        await user.clear(screen.getByLabelText('Mobile number'));
        await user.type(screen.getByLabelText('Mobile number'), '98765 43210');
        await user.click(screen.getByRole('button', { name: 'Send the code' }));
        await user.type(await screen.findByLabelText('6 digit code'), '000000');
        expect(screen.getByText(/Sent on WhatsApp to \+91 98765 43210/)).toBeTruthy();
        await user.click(screen.getByRole('button', { name: 'Log in' }));
        expect(await screen.findByText('That code is not right. Check the message.')).toBeTruthy();
        await user.clear(screen.getByLabelText('6 digit code'));
        await user.type(screen.getByLabelText('6 digit code'), '482913');
        await user.click(screen.getByRole('button', { name: 'Log in' }));
        expect(await screen.findByText('+91 98765 43210')).toBeTruthy();
        expect(screen.getByText('Logged in with your mobile number')).toBeTruthy();
        expect(screen.getByRole('link', { name: /Kovai Child Care, confirmed/ })).toBeTruthy();
        expect(screen.getByText('14 Nov 2020, cancelled')).toBeTruthy();
        expect(screen.getByRole('link', { name: 'Book again' }).getAttribute('href')).toBe('/nila');
        const login = calls.filter((c) => c.url === '/api/login').at(-1)!;
        expect(login.init.credentials).toBe('same-origin');
        expect(new Headers(login.init.headers).get('x-amz-content-sha256')).toMatch(/^[0-9a-f]{64}$/);
    });

    it('signs in with Google, from the button Google draws', async () => {
        const user = userEvent.setup();
        offers = { google: '1-a.apps.googleusercontent.com', nonce: 'n-1' };
        const claims = new TextEncoder().encode(JSON.stringify({ name: 'Zoë Test', email: 'zoe@example.com' }));
        const credential = `h.${btoa(String.fromCharCode(...claims)).replace(/=+$/, '')}.s`;
        let given = '';
        let signedIn: (response: { credential: string }) => void = () => undefined;
        vi.stubGlobal('google', { accounts: { id: {
            initialize: (config: { nonce: string; callback: typeof signedIn }) => { signedIn = config.callback; given = config.nonce; },
            renderButton: (parent: HTMLElement) => {
                const button = document.createElement('button');
                button.textContent = 'Continue with Google';
                button.onclick = () => signedIn({ credential });
                parent.appendChild(button);
            }
        } } });
        open('/login');
        await user.click(await screen.findByRole('button', { name: 'Continue with Google' }));
        expect(screen.queryByLabelText('Mobile number')).toBeNull();
        expect(await screen.findByRole('heading', { name: 'Your visits' })).toBeTruthy();
        expect(given).toBe('n-1');
        expect(calls.find((c) => c.url === '/api/login/options')!.init.credentials).toBe('same-origin');
        const sent = calls.find((c) => c.url === '/api/login/google')!;
        expect(sent.body).toEqual({ credential, refs: [] });
        expect(sent.init.credentials).toBe('same-origin');
        // Who it is, from the token, kept on this device only.
        expect(screen.getByText('Zoë Test')).toBeTruthy();
        expect(screen.getByText('zoe@example.com')).toBeTruthy();
        expect(screen.getByText('Logged in with Google')).toBeTruthy();
        await user.click(screen.getByRole('button', { name: 'Log out' }));
        await screen.findByRole('link', { name: 'Log in' });
        expect(localStorage.getItem('nalambook-profile')).toBeNull();
    });

    it('does not speak of a number to someone who signed in with Google', async () => {
        loggedIn = true;
        history = [];
        open('/visits');
        expect(await screen.findByText('Visits you book while logged in appear here.')).toBeTruthy();
        expect(screen.queryByText(/this number/)).toBeNull();
    });

    it('asks before deleting the history', async () => {
        const user = userEvent.setup();
        loggedIn = true;
        localStorage.setItem('nalambook-login', '9876543210');
        open('/visits');
        await user.click(await screen.findByRole('button', { name: 'Delete my history' }));
        expect(screen.getByText(/All 2 visits kept for 98765 43210 are removed/)).toBeTruthy();
        expect(calls.some((c) => c.url === '/api/me/delete')).toBe(false);
        await user.click(screen.getByRole('button', { name: 'Delete my history' }));
        expect(await screen.findByRole('link', { name: 'Log in' })).toBeTruthy();
        expect(calls.find((c) => c.url === '/api/me/delete')!.body).toEqual({ confirm: true });
        expect(localStorage.getItem('nalambook-login')).toBeNull();
    });

    it('says nothing about logging in where it is not offered', async () => {
        offered = false;
        open('/visits');
        await vi.waitFor(() => expect(calls.length).toBeGreaterThan(0));
        expect(screen.queryByRole('link', { name: 'Log in' })).toBeNull();
    });
});
