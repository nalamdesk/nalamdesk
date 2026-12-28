import { Injectable, signal } from '@angular/core';
import { CloudService } from './cloud.service';

/**
 * Whether this build offers NalamDesk Cloud pairing and online booking
 * (shared/features.ts). Screens show neither until this says so.
 */
@Injectable({ providedIn: 'root' })
export class CloudOfferService {
    readonly pairing = signal(false);
    readonly booking = signal(false);
    private loading: Promise<void> | null = null;

    constructor(private readonly cloud: CloudService) { }

    load(): Promise<void> {
        this.loading ??= this.ask();
        return this.loading;
    }

    /** Another device answers from now on: asks it, and has the pairing card start afresh. */
    refresh(): Promise<void> {
        this.pairing.set(false);
        this.loading = null;
        return this.load();
    }

    private async ask(): Promise<void> {
        try {
            const status = await this.cloud.getStatus();
            this.pairing.set(status?.offered?.pairing !== false);
            this.booking.set(status?.offered?.booking !== false);
        } catch {
            // Not answered, say by a clinic computer that is off: show the screens, and ask again next time.
            this.pairing.set(true);
            this.booking.set(true);
            this.loading = null;
        }
    }
}
