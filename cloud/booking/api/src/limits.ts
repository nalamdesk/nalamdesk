// The daily caps on public actions that cost money or fill the review queue.
// The numbers here are only fallbacks. A deployment sets its own in Parameter
// Store, so the values in force are not in this public repository.

export const DEFAULT_LIMITS = {
    /** Login codes to one number, from one address, and from the whole site. */
    codesPerNumber: 5,
    codesPerAddress: 10,
    codes: 200,
    /** Google sign-ins from one address. */
    signInsPerAddress: 50,
    /** Listings, claims and reports from one address, and from everyone together. */
    listingsPerAddress: 10,
    listings: 300
};

export type DailyLimits = typeof DEFAULT_LIMITS;

/**
 * Reads `{"codesPerNumber": n, ...}` over the fallbacks. A value that is not a
 * positive whole number keeps its fallback, so a typo cannot stop the API;
 * its name (never its value) is returned for the log.
 */
export function dailyLimits(json: string | undefined): { limits: DailyLimits; ignored: string[] } {
    const limits = { ...DEFAULT_LIMITS };
    if (!json) return { limits, ignored: [] };
    let given: unknown;
    try {
        given = JSON.parse(json);
    } catch {
        return { limits, ignored: ['(not JSON)'] };
    }
    if (!given || typeof given !== 'object' || Array.isArray(given)) return { limits, ignored: ['(not an object)'] };
    const ignored: string[] = [];
    for (const [name, value] of Object.entries(given)) {
        if (Object.hasOwn(DEFAULT_LIMITS, name) && Number.isSafeInteger(value) && (value as number) > 0) {
            limits[name as keyof DailyLimits] = value as number;
        } else {
            ignored.push(name.slice(0, 40));
        }
    }
    return { limits, ignored };
}
