/**
 * Two of a browser's workers writing one local copy would confuse what the
 * device has seen, so one holds the records at a time.
 */

export const recordsName = (organisation: string, device: string) => `nalamdesk-sealed-${organisation}-${device}`;

/** Held by a phone that answers ABDM with no page open, from before it has the records until after: it is done in a moment. */
export const wokenName = (records: string) => `${records}-woken`;

/** As long as a phone may stay awake for one push, with some to spare for closing. */
export const WOKEN_MS = 25_000;

type Locks = Pick<LockManager, 'request' | 'query'>;

/** Resolves with what lets go of `name`, or null when somebody else has it. */
export function take(locks: Locks, name: string, options: LockOptions = { ifAvailable: true }): Promise<(() => void) | null> {
    return new Promise((resolve, reject) => {
        locks.request(name, options, (lock) => {
            if (!lock) {
                resolve(null);
                return undefined;
            }
            return new Promise<void>((release) => { resolve(() => release()); });
        }).catch(reject);
    });
}

/** For a page: waits for a phone that is answering, and for nobody else. Freed when the page closes. */
export async function hold(locks: Locks | undefined, name: string): Promise<() => void> {
    if (!locks) return () => undefined;
    let release = await take(locks, name);
    if (!release) {
        const woken = (await locks.query()).held?.some((lock) => lock.name === wokenName(name));
        // With none awake now, one may have finished since the first try.
        release = await take(locks, name, woken ? { signal: AbortSignal.timeout(WOKEN_MS + 5000) } : undefined).catch(() => null);
    }
    if (!release) throw new Error('NalamDesk is already open in another tab on this device');
    return release;
}
