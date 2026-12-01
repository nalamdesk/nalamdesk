/**
 * @vitest-environment jsdom
 */
import '@angular/compiler';
import { Subject } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveEventsService } from './live-events.service';

vi.mock('./server-connection.service');

const zone: any = { run: (fn: () => void) => fn() };

describe('LiveEventsService', () => {
    afterEach(() => {
        delete (globalThis as any).electron;
    });

    it('follows the clinic computer\'s own events on the wanted topics', () => {
        let push: (e: any) => void = () => undefined;
        const stop = vi.fn();
        (globalThis as any).electron = { events: { onEvent: vi.fn((cb) => { push = cb; return stop; }) } };
        const heard: string[] = [];
        const unsubscribe = new LiveEventsService(zone).watch(['queue'], (e) => heard.push(e.topic));
        push({ topic: 'queue', method: 'completeConsultation' });
        push({ topic: 'billing' });
        push({ topic: 'resync' });
        expect(heard).toEqual(['queue', 'resync']);
        unsubscribe();
        expect(stop).toHaveBeenCalled();
    });

    it('follows the server stream on a joined computer or browser', () => {
        const events = new Subject<any>();
        const server: any = { events, startEvents: vi.fn() };
        const heard: string[] = [];
        const unsubscribe = new LiveEventsService(zone, server).watch(['queue'], (e) => heard.push(e.topic));
        expect(server.startEvents).toHaveBeenCalled();
        events.next({ topic: 'queue' });
        events.next({ topic: 'patients' });
        unsubscribe();
        events.next({ topic: 'queue' });
        expect(heard).toEqual(['queue']);
    });
});
