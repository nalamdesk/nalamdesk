// Google's sign-in button. The script is Google's and is loaded only on the
// login page; infra/lib/booking-stack.ts allows it in the site's CSP.
export const GOOGLE_SCRIPT = 'https://accounts.google.com/gsi/client';

interface GoogleId {
    initialize(config: { client_id: string; nonce: string; callback(response: { credential: string }): void }): void;
    renderButton(parent: HTMLElement, options: Record<string, string | number>): void;
}

declare global {
    interface Window {
        google?: { accounts: { id: GoogleId } };
    }
}

let loading: Promise<GoogleId> | undefined;

function load(): Promise<GoogleId> {
    if (window.google) return Promise.resolve(window.google.accounts.id);
    loading ??= new Promise<GoogleId>((resolve, reject) => {
        const script = document.createElement('script');
        script.src = GOOGLE_SCRIPT;
        script.async = true;
        const failed = () => {
            // Forgotten, so opening the page again tries again.
            loading = undefined;
            script.remove();
            reject(new Error('google sign-in did not load'));
        };
        script.onload = () => (window.google ? resolve(window.google.accounts.id) : failed());
        script.onerror = failed;
        document.head.appendChild(script);
    });
    return loading;
}

export async function googleButton(parent: HTMLElement, clientId: string, nonce: string, onCredential: (credential: string) => void): Promise<void> {
    const id = await load();
    id.initialize({ client_id: clientId, nonce, callback: (response) => onCredential(response.credential) });
    parent.replaceChildren();
    id.renderButton(parent, { theme: 'outline', size: 'large', text: 'continue_with', width: Math.min(parent.clientWidth || 320, 400) });
}
