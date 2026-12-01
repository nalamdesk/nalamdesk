/**
 * @vitest-environment jsdom
 */
import '@angular/compiler';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueueHistoryComponent, minutesBetween, shiftDay } from './queue-history.component';

vi.mock('../services/api.service');

describe('QueueHistoryComponent', () => {
    let data: { invoke: ReturnType<typeof vi.fn> };
    let component: QueueHistoryComponent;

    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date(2026, 11, 1, 15));
        data = {
            invoke: vi.fn(async (_method: string, day: string) => ({
                date: day,
                issued: 3,
                completed: [
                    { id: 1, tokenNo: 1, patientId: 7, patientName: 'Meena', urgency: 'routine', appointmentId: 4, appointmentTime: '09:30',
                        visitId: 11, checkInTime: '2026-12-01 03:50:00', startedAt: '2026-12-01 04:00:00', completedAt: '2026-12-01 04:12:00', doctorName: 'Dr Asha' },
                    { id: 2, tokenNo: 2, patientId: 8, patientName: 'Ravi', urgency: 'routine', appointmentId: null, appointmentTime: null,
                        visitId: 12, checkInTime: '2026-12-01 04:05:00', startedAt: '2026-12-01 04:15:00', completedAt: '2026-12-01 04:23:00', doctorName: 'Dr Asha' }
                ]
            }))
        };
        component = new QueueHistoryComponent(data as any, { run: (fn: () => void) => fn() } as any);
    });

    afterEach(() => vi.useRealTimers());

    it('opens on today and loads that day', async () => {
        expect(component.day).toBe('2026-12-01');
        await component.load();
        expect(data.invoke).toHaveBeenCalledWith('getQueueHistory', '2026-12-01');
        expect(component.history?.completed).toHaveLength(2);
        expect(component.bookedCount).toBe(1);
        expect(component.averageMinutes).toBe(10);
    });

    it('steps back a day but never past today', async () => {
        component.step(-1);
        expect(component.day).toBe('2026-11-30');
        expect(data.invoke).toHaveBeenLastCalledWith('getQueueHistory', '2026-11-30');
        component.step(1);
        component.step(1);
        expect(component.day).toBe('2026-12-01');
        expect(data.invoke).toHaveBeenCalledTimes(2);
    });

    it('shows a readable error when the day cannot load', async () => {
        data.invoke.mockRejectedValueOnce(new Error('Forbidden'));
        await component.load();
        expect(component.error).toBe('Could not load history: Forbidden');
        expect(component.loading).toBe(false);
    });

    it('ignores a half-typed date', async () => {
        component.day = '2026-1';
        await component.load();
        expect(data.invoke).not.toHaveBeenCalled();
    });
});

describe('history helpers', () => {
    it('shifts days across month and year ends', () => {
        expect(shiftDay('2026-03-01', -1)).toBe('2026-02-28');
        expect(shiftDay('2026-12-31', 1)).toBe('2027-01-01');
    });

    it('measures consultation minutes', () => {
        expect(minutesBetween('2026-12-01 04:00:00', '2026-12-01 04:12:30')).toBe(13);
        expect(minutesBetween(null, '2026-12-01 04:12:00')).toBeNull();
    });
});
