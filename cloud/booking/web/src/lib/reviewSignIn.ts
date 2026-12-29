// Staff sign-in for /review: Cognito's sign-in pages with PKCE, then the API
// trades the code for a token, so this page only ever calls its own site.
import { reviewRequest } from './api';

const TOKEN = 'nalambook.review';
const PENDING = 'nalambook.review.pending';

interface Config {
    clientId: string;
    authDomain: string;
}

const redirectUri = () => `${window.location.origin}/review`;
const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const random = (length: number) => base64url(crypto.getRandomValues(new Uint8Array(length)));

export function savedToken(): string | null {
    const saved = JSON.parse(sessionStorage.getItem(TOKEN) ?? 'null') as { token: string; expires: number } | null;
    return saved && saved.expires > Date.now() ? saved.token : null;
}

export const forgetToken = () => sessionStorage.removeItem(TOKEN);

export async function startSignIn(): Promise<void> {
    const { clientId, authDomain } = await reviewRequest<Config>('/config', null);
    const verifier = random(48);
    const state = random(16);
    sessionStorage.setItem(PENDING, JSON.stringify({ verifier, state }));
    const challenge = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
    const query = new URLSearchParams({
        response_type: 'code', client_id: clientId, redirect_uri: redirectUri(), scope: 'openid',
        code_challenge_method: 'S256', code_challenge: challenge, state
    });
    window.location.assign(`https://${authDomain}/oauth2/authorize?${query}`);
}

let finishing: Promise<string> | null = null;

/** Trades the code in the address for a token. A code works once, so only once. */
export function finishSignIn(params: URLSearchParams): Promise<string> {
    return (finishing ??= (async () => {
        const pending = JSON.parse(sessionStorage.getItem(PENDING) ?? 'null') as { verifier: string; state: string } | null;
        sessionStorage.removeItem(PENDING);
        window.history.replaceState(null, '', '/review');
        if (!pending || pending.state !== params.get('state')) throw new Error('Sign-in did not match.');
        const answer = await reviewRequest<{ token: string; expiresIn: number }>('/token', null, 'POST', {
            code: params.get('code'), verifier: pending.verifier, redirectUri: redirectUri()
        });
        sessionStorage.setItem(TOKEN, JSON.stringify({ token: answer.token, expires: Date.now() + (answer.expiresIn - 60) * 1000 }));
        return answer.token;
    })().finally(() => { finishing = null; }));
}

export async function signOut(): Promise<void> {
    forgetToken();
    const { clientId, authDomain } = await reviewRequest<Config>('/config', null);
    window.location.assign(`https://${authDomain}/logout?${new URLSearchParams({ client_id: clientId, logout_uri: redirectUri() })}`);
}
