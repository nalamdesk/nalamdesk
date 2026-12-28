// The visits asked for from this device, so a patient can come back without
// typing a reference. Only the clinic and the time are kept, never the
// patient's name, number or reason, and everything works if storage is off.
import { addDays, istToday } from './dates';

export interface SavedVisit {
    ref: string;
    clinicName: string;
    date: string | null;
    time: string | null;
    status: 'Requested' | 'Accepted' | 'Declined' | 'Cancelled';
    savedAt: number;
}

const KEY = 'nalambook-visits';
const KEEP_UNDATED_MS = 30 * 24 * 60 * 60 * 1000;

const current = (visit: SavedVisit, now: number) =>
    visit.date ? visit.date >= addDays(istToday(now), -1) : now - visit.savedAt < KEEP_UNDATED_MS;

export function savedVisits(now = Date.now()): SavedVisit[] {
    try {
        const list = JSON.parse(localStorage.getItem(KEY) ?? '[]') as SavedVisit[];
        return Array.isArray(list) ? list.filter((visit) => visit?.ref && current(visit, now)) : [];
    } catch {
        return [];
    }
}

function write(list: SavedVisit[]): void {
    try {
        localStorage.setItem(KEY, JSON.stringify(list.slice(0, 20)));
    } catch {
        // Private browsing or blocked storage: the reference still works.
    }
}

export function saveVisit(visit: Omit<SavedVisit, 'savedAt'>): void {
    const list = savedVisits();
    const savedAt = list.find((v) => v.ref === visit.ref)?.savedAt ?? Date.now();
    write([{ ...visit, savedAt }, ...list.filter((v) => v.ref !== visit.ref)]);
}

export function forgetVisit(ref: string): void {
    write(savedVisits().filter((v) => v.ref !== ref));
}
