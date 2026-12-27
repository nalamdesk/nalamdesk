import { Injectable } from '@angular/core';

/** ABDM's transactions and patient tokens last about half an hour. */
export const ABHA_DRAFT_TTL_MS = 30 * 60 * 1000;

/** Module-wide, so sign-out can drop it without building the service. */
const drafts = new Map<string, { state: object; savedAt: number }>();
let session = 0;

/** Sign-out and an ended session forget every kept place. */
export function clearAbhaDrafts(): void {
    drafts.clear();
    session++;
}

/**
 * Where a closed ABHA setup had got to, so the desk can carry on. Memory only:
 * nothing is written to disk, and a reload, sign-out or app restart drops it.
 * The dialog never puts an Aadhaar number or a code in here.
 */
@Injectable({ providedIn: 'root' })
export class AbhaDraftService {
    /** Which signed-in session this is; a dialog from an ended one may not save. */
    get session(): number {
        return session;
    }

    save(patientId: number | null, workerName: string, state: object, from = session): void {
        if (!patientId || from !== session) return;
        drafts.set(this.key(patientId, workerName), { state, savedAt: Date.now() });
    }

    get<T>(patientId: number | null, workerName: string): T | null {
        const key = this.key(patientId, workerName);
        const draft = drafts.get(key);
        if (!draft) return null;
        if (Date.now() - draft.savedAt >= ABHA_DRAFT_TTL_MS) {
            drafts.delete(key);
            return null;
        }
        return draft.state as T;
    }

    clear(patientId: number | null, workerName: string): void {
        drafts.delete(this.key(patientId, workerName));
    }

    /** A draft belongs to one patient and to the desk user who started it. */
    private key(patientId: number | null, workerName: string): string {
        return `${patientId}|${workerName}`;
    }
}
