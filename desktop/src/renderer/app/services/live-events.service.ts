import { Injectable, NgZone, Optional } from '@angular/core';
import { ServerConnectionService } from './server-connection.service';

export interface LiveEvent {
    topic: string;
    method?: string;
}

/**
 * One way for a page to follow live changes, wherever it runs: the clinic
 * computer hears its main process (which also relays changes made on joined
 * computers), and a joined computer or browser hears the server's events
 * stream. Events name a topic, never data: the page refetches.
 */
@Injectable({ providedIn: 'root' })
export class LiveEventsService {
    constructor(private readonly zone: NgZone, @Optional() private readonly server?: ServerConnectionService) { }

    /** Calls back for each change on one of the topics (and on resync); returns the unsubscribe. */
    watch(topics: string[], callback: (event: LiveEvent) => void): () => void {
        const wanted = new Set([...topics, 'resync']);
        const local = (globalThis as any).electron?.events?.onEvent;
        if (typeof local === 'function') {
            const stop = local((event: LiveEvent) => {
                if (event && wanted.has(event.topic)) this.zone.run(() => callback(event));
            });
            return typeof stop === 'function' ? stop : () => undefined;
        }
        if ((globalThis as any).electron || !this.server) return () => undefined;
        this.server.startEvents();
        const sub = this.server.events.subscribe((event) => {
            if (wanted.has(event.topic)) callback(event);
        });
        return () => sub.unsubscribe();
    }
}
