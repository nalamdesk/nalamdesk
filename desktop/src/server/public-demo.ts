// The public demo clinic (NALAMDESK_DEMO=1): anyone on the internet signs in
// as one shared doctor, so what would reach outside the server or lock other
// visitors out is off. Its data lives in memory and is replaced every hour.

export const PUBLIC_DEMO_USERNAME = 'doctor';

/**
 * Refused in the demo besides ABDM's gateway calls (app.ts): the shared
 * password, whose change would sign every other visitor out.
 */
export const OFF_IN_PUBLIC_DEMO: ReadonlySet<string> = new Set(['updateUserPassword']);
