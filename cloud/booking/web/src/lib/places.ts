// States, districts and taluks (../../../places, written by scripts/places.py).
// Loaded when a screen first needs them, so the first page stays small.
import { useEffect, useState, useRef } from 'react';

export type Taluk = [number, string];
export type District = [number, string, Taluk[]];
export type State = [number, string, District[]];

export interface Area {
    state?: number;
    district?: number;
    taluk?: number;
}

let loading: Promise<State[]> | null = null;
export const loadPlaces = () => (loading ??= import('../../../places/places.json').then((m) => m.default as unknown as State[]));

const pinFiles = import.meta.glob<{ default: Record<string, number[]> }>('../../../places/pins-*.json');

/** The area a PIN code is in, or null when we do not know it. */
export async function lookupPin(pin: string): Promise<Area | null> {
    const file = pinFiles[`../../../places/pins-${pin[0]}.json`];
    if (!/^\d{6}$/.test(pin) || !file) return null;
    const [district, taluk] = (await file()).default[pin] ?? [];
    if (!district) return null;
    const state = (await loadPlaces()).find(([, , list]) => list.some(([code]) => code === district));
    return state ? { state: state[0], district, taluk } : null;
}

/** Looks PIN codes up, answering only for the one typed last. */
export function usePinLookup() {
    const latest = useRef(0);
    return {
        /** The area was chosen another way, so a lookup still running no longer counts. */
        cancel: () => { latest.current += 1; },
        lookup: (pin: string, done: (area: Area | null) => void) => {
            const turn = ++latest.current;
            if (pin.length === 6) void lookupPin(pin).then((area) => { if (turn === latest.current) done(area); });
        }
    };
}

export function usePlaces(): State[] {
    const [places, setPlaces] = useState<State[]>([]);
    useEffect(() => {
        loadPlaces().then(setPlaces).catch(() => undefined);
    }, []);
    return places;
}

export const stateIn = (places: State[], code?: number) => places.find(([c]) => c === code);
export const districtIn = (places: State[], area: Area) => stateIn(places, area.state)?.[2].find(([c]) => c === area.district);
export const talukIn = (places: State[], area: Area) => districtIn(places, area)?.[2].find(([c]) => c === area.taluk);

/** `d569`, `s33` or `all`: what the directory is asked for. */
export const areaCode = (area: Area) => (area.district ? `d${area.district}` : area.state ? `s${area.state}` : 'all');

/** True when something in `place` falls inside the area the visitor chose. */
export const inArea = (place: Area, area: Area) =>
    (!area.state || place.state === area.state)
    && (!area.district || place.district === area.district)
    && (!area.taluk || place.taluk === area.taluk);

const KEY = 'nalambook.area';

export function savedArea(): Area {
    try {
        const value = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Area;
        return { state: Number(value.state) || undefined, district: Number(value.district) || undefined, taluk: Number(value.taluk) || undefined };
    } catch {
        return {};
    }
}

export function saveArea(area: Area): void {
    try {
        localStorage.setItem(KEY, JSON.stringify(area));
    } catch {
        // The browser blocks storage; the choice lasts for this visit only.
    }
}
