/**
 * @vitest-environment jsdom
 */
import '@angular/compiler';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueueBoardComponent, boardBlocks, sqliteUtc, type QueueBoard } from './queue-board.component';

vi.mock('../services/api.service');

const entry = (id: number, tokenNo: number, status: string, extra: Record<string, unknown> = {}) => ({
    id, tokenNo, tokenDate: '2026-12-01', status, urgency: 'routine', patientName: `Patient ${tokenNo}`,
    appointmentId: null, appointmentTime: null, checkInTime: null, startedAt: null, completedAt: null, doctorName: null,
    ...extra
});

function board(overrides: Partial<QueueBoard> = {}): QueueBoard {
    return {
        date: '2026-12-01',
        current: [entry(2, 2, 'in-consult', { doctorName: 'Dr Asha' })],
        waiting: [entry(4, 4, 'waiting', { urgency: 'urgent' }), entry(3, 3, 'waiting')],
        completed: [entry(1, 1, 'completed')],
        issued: 4,
        ...overrides
    };
}

describe('QueueBoardComponent', () => {
    let data: { invoke: ReturnType<typeof vi.fn> };
    let zone: any;
    let listeners: Array<(e: any) => void>;
    let live: any;
    let component: QueueBoardComponent;

    beforeEach(() => {
        vi.useFakeTimers();
        data = { invoke: vi.fn().mockResolvedValue(board()) };
        zone = { run: (fn: () => void) => fn() };
        listeners = [];
        live = {
            watch: vi.fn((topics: string[], cb: (e: any) => void) => {
                listeners.push(cb);
                return vi.fn();
            })
        };
        component = new QueueBoardComponent(data as any, zone, live);
    });

    afterEach(() => {
        component.ngOnDestroy();
        vi.useRealTimers();
    });

    it('shows the running token, the next token, and every token in number order', async () => {
        await component.load();
        expect(data.invoke).toHaveBeenCalledWith('getQueueBoard');
        expect(component.now?.tokenNo).toBe(2);
        // Next follows the queue order (urgent first), not the token number.
        expect(component.next?.tokenNo).toBe(4);
        expect(component.blocks.map((b) => b.tokenNo)).toEqual([1, 2, 3, 4]);
        expect(component.blockClass(component.blocks[1])).toContain('bg-blue-600');
        expect(component.blockClass(component.blocks[0])).toContain('emerald');
        expect(component.blockClass(component.blocks[3])).toContain('border-blue-400');
        expect(component.blockTitle(component.blocks[3])).toBe('Token 4: Patient 4, next');
        expect(component.isUrgent(component.blocks[3])).toBe(true);
    });

    it('moves on to the next token when a consultation finishes elsewhere', async () => {
        component.ngOnInit();
        await vi.advanceTimersByTimeAsync(0);
        expect(live.watch).toHaveBeenCalledWith(['queue', 'appointments'], expect.any(Function));
        expect(component.now?.tokenNo).toBe(2);

        data.invoke.mockResolvedValue(board({
            current: [],
            waiting: [entry(4, 4, 'waiting'), entry(3, 3, 'waiting')],
            completed: [entry(1, 1, 'completed'), entry(2, 2, 'completed')]
        }));
        // A completion raises several topics; one refetch follows.
        listeners[0]({ topic: 'queue' });
        listeners[0]({ topic: 'appointments' });
        await vi.advanceTimersByTimeAsync(200);
        expect(data.invoke).toHaveBeenCalledTimes(2);
        expect(component.now).toBeNull();
        expect(component.board?.completed.map((e) => e.tokenNo)).toEqual([1, 2]);
    });

    it('polls as a fallback and stops everything on destroy', async () => {
        component.ngOnInit();
        await vi.advanceTimersByTimeAsync(30_000);
        expect(data.invoke).toHaveBeenCalledTimes(2);
        const stop = live.watch.mock.results[0].value;
        component.ngOnDestroy();
        expect(stop).toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(data.invoke).toHaveBeenCalledTimes(2);
    });

    it('hides itself for a role that cannot read the board', async () => {
        data.invoke.mockRejectedValue(new Error('Forbidden'));
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        await component.load();
        expect(component.available).toBe(false);
    });

    it('marks loaded after the first read ends, whether it worked or failed', async () => {
        expect(component.loaded).toBe(false);
        await component.load();
        expect(component.loaded).toBe(true);
        data.invoke.mockRejectedValue(new Error('down'));
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const failed = new QueueBoardComponent(data as any, zone, live);
        expect(failed.loaded).toBe(false);
        await failed.load();
        expect(failed.loaded).toBe(true);
    });

    it('marks a token carried over from an earlier day', async () => {
        data.invoke.mockResolvedValue(board({ waiting: [entry(9, 7, 'waiting', { tokenDate: '2026-11-30' })], current: [], completed: [] }));
        await component.load();
        expect(component.blockTitle(component.blocks[0])).toBe('Token 7 (from 2026-11-30): Patient 7, next');
    });
});

describe('board helpers', () => {
    it('reads SQLite UTC timestamps as UTC', () => {
        expect(sqliteUtc('2026-12-01 04:30:00')?.toISOString()).toBe('2026-12-01T04:30:00.000Z');
        expect(sqliteUtc(null)).toBeNull();
        expect(sqliteUtc('not a time')).toBeNull();
    });

    it('orders carried-over tokens before today\'s', () => {
        const b = board({
            completed: [],
            current: [entry(5, 1, 'in-consult')],
            waiting: [entry(6, 9, 'waiting', { tokenDate: '2026-11-30' })]
        });
        expect(boardBlocks(b).map((e) => e.id)).toEqual([6, 5]);
        expect(boardBlocks(null)).toEqual([]);
    });
});
