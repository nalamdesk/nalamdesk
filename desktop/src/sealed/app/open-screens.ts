/**
 * Leaves these pages for NalamDesk's screens. Someone who has just typed their
 * username and password here is signed in there, by putting what the screens
 * keep for a signed-in tab where they look for it (`auth.service.ts`,
 * `server-connection.service.ts`); the browser test fails if those move.
 */
import type { RecordsClient } from '../worker/records-client';

export async function openScreens(records: RecordsClient, who: { username: string; password: string } | null,
    home: 'dashboard' | 'getting-started' = 'dashboard'): Promise<void> {
    // The screens' own sign-in, unless it has been done here.
    let page = 'login';
    if (who) {
        try {
            const response = await records.request('http', { method: 'POST', path: '/api/auth/login', headers: {}, body: JSON.stringify(who) });
            // A wrong password leaves the screens' own sign-in to say so.
            const signedIn = response.status === 200 ? JSON.parse(response.body ?? '{}') : null;
            // Someone with several facilities chooses one on the screens' sign-in.
            if (signedIn && (signedIn.facilities?.length ?? 0) <= 1) {
                const { token, refreshToken, expiresIn, user, facilityId } = signedIn;
                sessionStorage.setItem('nalamdesk_session', JSON.stringify({ token, refreshToken, expiresAt: Date.now() + expiresIn * 1000 }));
                sessionStorage.setItem('nalamdesk_user', JSON.stringify({ ...user, facilityId }));
                page = user.password_reset_required ? 'change-password' : home;
            }
        } catch (error) {
            // The screens' own sign-in is still there to try, and to say what is wrong.
            console.warn('[sealed] not signed in ahead of the screens', error);
        }
    }
    // Lets go of the records, so that the screens' own worker can hold them.
    await records.request('close', undefined).catch((error) => console.warn('[sealed] the records did not close', error));
    location.assign(`/screens/index.html#/${page}`);
}
