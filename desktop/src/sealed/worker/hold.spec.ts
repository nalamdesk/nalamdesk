import { describe, expect, it } from 'vitest';
import { hold, take, wokenName } from './hold';

/** The browser's locks, as much of them as is used. */
function madeUpLocks() {
    const held = new Map<string, Promise<unknown>>();
    const request = async (name: string, options: LockOptions, work: (lock: Lock | null) => unknown) => {
        while (held.has(name)) {
            if (options.ifAvailable) return work(null);
            await Promise.race([held.get(name), new Promise((_, reject) => options.signal?.addEventListener('abort', () => reject(options.signal!.reason)))]);
        }
        const done = Promise.resolve(work({ name, mode: 'exclusive' }));
        held.set(name, done.finally(() => held.delete(name)));
        return held.get(name);
    };
    return { request, query: async () => ({ held: [...held.keys()].map((name) => ({ name })), pending: [] }) } as unknown as LockManager;
}

describe('holding the records', () => {
    it('is refused while another page has them', async () => {
        const locks = madeUpLocks();
        const release = await hold(locks, 'records');
        await expect(hold(locks, 'records')).rejects.toThrow('already open in another tab');
        release();
        await new Promise((resolve) => setTimeout(resolve, 0));
        await expect(hold(locks, 'records')).resolves.toBeTypeOf('function');
    });

    it('waits for a phone that was woken, which is done in a moment', async () => {
        const locks = madeUpLocks();
        const release = await take(locks, 'records');
        const releaseWoken = await take(locks, wokenName('records'));
        let opened = false;
        const page = hold(locks, 'records').then(() => { opened = true; });
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(opened).toBe(false);
        release!();
        releaseWoken!();
        await page;
    });

    it('opens when the phone finishes just as the page looks for it', async () => {
        const locks = madeUpLocks();
        const release = await take(locks, 'records');
        const query = async () => {
            release!();
            await new Promise((resolve) => setTimeout(resolve, 0));
            return { held: [], pending: [] };
        };
        await expect(hold({ request: locks.request, query }, 'records')).resolves.toBeTypeOf('function');
    });
});
