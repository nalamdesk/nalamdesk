import { describe, expect, it, vi } from 'vitest';
import { NotificationBellComponent } from './notification-bell.component';

const note = { id: 7, kind: 'consent-granted', created_at: '2026-12-31 10:00:00', read_at: null, patient_id: 3, patient_name: 'Meena', abha_address: 'meena@sbx' };

function make(invoke = vi.fn(async () => ({ items: [note], unread: 1 }))) {
    let changed: () => void = () => undefined;
    const stop = vi.fn();
    const live = { watch: vi.fn((_: string[], cb: () => void) => { changed = cb; return stop; }) };
    const router = { navigate: vi.fn(async () => true) };
    const bell = new NotificationBellComponent({ invoke } as any, live as any, router as any,
        { markForCheck: vi.fn(), detectChanges: vi.fn() } as any);
    return { bell, invoke, router, stop, change: () => changed() };
}

describe('NotificationBellComponent', () => {
    it('loads on start and again on a live change, and stops watching', async () => {
        const { bell, invoke, stop, change } = make();
        bell.ngOnInit();
        await vi.waitFor(() => expect(bell.unread).toBe(1));
        change();
        expect(invoke).toHaveBeenCalledTimes(2);
        bell.ngOnDestroy();
        expect(stop).toHaveBeenCalled();
    });

    it('marks one read and opens the patient records', async () => {
        const { bell, invoke, router } = make();
        await bell.open(note);
        expect(invoke).toHaveBeenCalledWith('markNotificationsRead', { id: 7 });
        expect(router.navigate).toHaveBeenCalledWith(['/patients', 3], { queryParams: { tab: 'external' } });
    });

    it('ignores an older answer that arrives after a newer one', async () => {
        let finishOld: (value: unknown) => void = () => undefined;
        const invoke = vi.fn()
            .mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }))
            .mockResolvedValue({ items: [], unread: 0 });
        const { bell } = make(invoke as any);
        const old = bell.load();
        await bell.markRead();
        finishOld({ items: [note], unread: 1 });
        await old;
        expect(bell.unread).toBe(0);
    });

    it('stays quiet when it cannot load', async () => {
        const { bell } = make(vi.fn(async () => { throw new Error('offline'); }) as any);
        await bell.load();
        expect(bell.items).toEqual([]);
        expect(bell.title(note)).toBe('Patient approved your records request');
        expect(bell.when(note)).toBe('2026-12-31T10:00:00Z');
    });
});
