// Sign in with Google: the page gets an ID token from Google and posts it here.
// Only the user ID in it is used, and that only as an HMAC (see login.ts).
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';

const GOOGLE_KEYS = 'https://www.googleapis.com/oauth2/v3/certs';
const CLIENT_ID = /^[\w-]+\.apps\.googleusercontent\.com$/;

export interface GoogleSignIn {
    /** The site's OAuth client ID, which is public. */
    readonly clientId: string;
    /** Google's user ID from a valid ID token issued to this site with this nonce, else null. */
    subject(credential: string, nonce: string): Promise<string | null>;
}

/** The client ID in the `{"clientId": "..."}` setting, or undefined. */
export function googleClientId(json: string | undefined): string | undefined {
    try {
        const { clientId } = JSON.parse(json ?? '') as { clientId?: unknown };
        return typeof clientId === 'string' && CLIENT_ID.test(clientId) ? clientId : undefined;
    } catch {
        return undefined;
    }
}

export function googleSignIn(clientId: string, keys: JWTVerifyGetKey = createRemoteJWKSet(new URL(GOOGLE_KEYS))): GoogleSignIn {
    return {
        clientId,
        async subject(credential, nonce) {
            try {
                const { payload } = await jwtVerify(credential, keys, {
                    algorithms: ['RS256'],
                    issuer: ['https://accounts.google.com', 'accounts.google.com'],
                    audience: clientId,
                    requiredClaims: ['sub', 'exp', 'iat'],
                    // Signing in posts the token at once; an old one is a replay.
                    maxTokenAge: '10 minutes',
                    clockTolerance: 60
                });
                return payload.nonce === nonce && payload.sub ? payload.sub : null;
            } catch (error) {
                // The error's name only: a token holds the patient's email.
                console.warn(JSON.stringify({ msg: 'google token refused', error: (error as Error).name }));
                return null;
            }
        }
    };
}
