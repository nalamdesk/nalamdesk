/** The worker that holds the records, and the one a phone is woken in. */
const RECORDS_CODE = ['records.worker.js', 'sw.js'];

/** For the pages of sealed records: nothing from anywhere else, and no inline script. */
export const PAGE_HEADERS: Record<string, string> = {
    'content-security-policy': "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff'
};

/**
 * The clinic's screens: the same, but their components style themselves inline,
 * and the page names its own folder as the base for its addresses.
 */
const SCREEN_HEADERS: Record<string, string> = {
    ...PAGE_HEADERS,
    'content-security-policy': PAGE_HEADERS['content-security-policy'].replace("base-uri 'none'", "base-uri 'self'")
        + "; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:"
};

/**
 * `file` is the path served, relative to the pages' folder. `cloud` is where
 * NalamDesk Cloud is: only the code that holds the records calls it, not a page.
 */
export function headersFor(file: string, cloud: string[] = []): Record<string, string> {
    if (/^screens[/\\]/.test(file)) return SCREEN_HEADERS;
    if (!RECORDS_CODE.includes(file) || !cloud.length) return PAGE_HEADERS;
    return { ...PAGE_HEADERS, 'content-security-policy': `${PAGE_HEADERS['content-security-policy']}; connect-src 'self' ${cloud.join(' ')}` };
}
