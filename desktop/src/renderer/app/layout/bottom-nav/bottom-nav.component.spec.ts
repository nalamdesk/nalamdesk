import { describe, it, expect } from 'vitest';
import { BottomNavComponent, BOTTOM_NAV_ITEMS } from './bottom-nav.component';

const at = (url: string) => new BottomNavComponent({ url } as any);
const activeTabs = (url: string) => {
    const nav = at(url);
    return [...nav.items.filter((item) => nav.isActive(item.path)).map((item) => item.label), ...(nav.moreActive() ? ['More'] : [])];
};

describe('BottomNavComponent', () => {
    it('offers Home, Queue, Patients and Appointments beside More', () => {
        expect(BOTTOM_NAV_ITEMS.map((item) => item.label)).toEqual(['Home', 'Queue', 'Patients', 'Appointments']);
    });

    it('marks exactly one tab for the page that is open', () => {
        expect(activeTabs('/dashboard')).toEqual(['Home']);
        expect(activeTabs('/queue')).toEqual(['Queue']);
        expect(activeTabs('/patients/12')).toEqual(['Patients']);
        expect(activeTabs('/patients?new=1')).toEqual(['Patients']);
        expect(activeTabs('/appointments')).toEqual(['Appointments']);
    });

    it('marks More for pages that are only in the menu', () => {
        // Queue history is its own page, not a part of the queue.
        expect(activeTabs('/queue-history')).toEqual(['More']);
        expect(activeTabs('/settings')).toEqual(['More']);
        expect(activeTabs('/visits')).toEqual(['More']);
    });
});
