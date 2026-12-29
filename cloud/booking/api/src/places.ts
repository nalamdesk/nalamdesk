// The states, districts and taluks a clinic can be listed under, by their
// Local Government Directory codes (../../places/places.json).
import tree from '../../places/places.json' with { type: 'json' };

type Tree = [number, string, [number, string, [number, string][]][]][];

const districts = new Map<number, { state: number; taluks: Set<number> }>();
const states = new Set<number>();
for (const [state, , list] of tree as unknown as Tree) {
    states.add(state);
    for (const [district, , taluks] of list) districts.set(district, { state, taluks: new Set(taluks.map(([code]) => code)) });
}

export interface Area {
    state: number;
    district: number;
    taluk?: number;
}

/** The area these codes name, or null when they do not belong together. Taluk is optional. */
export function cleanArea(state: unknown, district: unknown, taluk?: unknown): Area | null {
    if (typeof state !== 'number' || typeof district !== 'number') return null;
    const found = districts.get(district);
    if (!found || found.state !== state) return null;
    if (taluk === undefined || taluk === null || taluk === 0) return { state, district };
    return typeof taluk === 'number' && found.taluks.has(taluk) ? { state, district, taluk } : null;
}

/** `all`, `s<state>` or `d<district>` as the start of a published listing's sort key. */
export function areaPrefix(area: string): string | null {
    if (area === 'all') return '';
    const match = /^([sd])(\d{1,4})$/.exec(area);
    if (!match) return null;
    const code = Number(match[2]);
    if (match[1] === 's') return states.has(code) ? `${code}#` : null;
    const found = districts.get(code);
    return found ? `${found.state}#${code}#` : null;
}
