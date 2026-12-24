/** For the pages of sealed records: nothing from anywhere else, and no inline script. */
export const PAGE_HEADERS: Record<string, string> = {
    'content-security-policy': "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff'
};
