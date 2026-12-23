/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { CatalogTypeaheadComponent } from './catalog-typeahead.component';

describe('CatalogTypeaheadComponent', () => {
    let component: CatalogTypeaheadComponent;

    beforeEach(() => {
        component = new CatalogTypeaheadComponent();
        component.searchFn = vi.fn().mockResolvedValue([{ id: 1, name: 'Influenza' }]);
        component.createFn = vi.fn().mockResolvedValue({ id: 2, name: 'Viral fever' });
    });

    it('emits a picked catalog row', () => {
        const picked = vi.fn();
        component.picked.subscribe(picked);
        component.pick({ id: 1, name: 'Influenza' });
        expect(component.value).toBe('Influenza');
        expect(picked).toHaveBeenCalledWith({ id: 1, name: 'Influenza' });
        expect(component.open).toBe(false);
    });

    it('adds a new catalog row then selects it', async () => {
        component.value = 'Viral fever';
        const picked = vi.fn();
        component.picked.subscribe(picked);
        await component.addNew();
        expect(component.createFn).toHaveBeenCalledWith('Viral fever');
        expect(picked).toHaveBeenCalledWith({ id: 2, name: 'Viral fever' });
    });

    it('keeps typed text usable when add new fails', async () => {
        component.value = 'Viral fever';
        component.createFn = vi.fn().mockRejectedValue(new Error('DUPLICATE_ACTIVE_NAME'));
        await component.addNew();
        expect(component.value).toBe('Viral fever');
        expect(component.error).toMatch(/already/i);
    });

    it('searches on opening and after typing, and ignores failed searches', async () => {
        vi.useFakeTimers();
        component.onInput('flu');
        await vi.advanceTimersByTimeAsync(160);
        expect(component.searchFn).toHaveBeenCalledWith('flu');
        vi.useRealTimers();

        component.searchFn = vi.fn().mockRejectedValue(new Error('offline'));
        component.value = 'x';
        component.openList();
        await Promise.resolve();
        expect(component.hits).toEqual([]);
    });

    it('offers Add new only when the typed name is not already a hit', () => {
        component.value = 'Viral fever';
        component.hits = [{ id: 1, name: 'Influenza' }];
        expect(component.canAdd).toBe(true);
        component.hits = [{ id: 2, name: 'Viral fever' }];
        expect(component.canAdd).toBe(false);
    });

    it('subtitles enriched rows with generic, brand, and ICD codes', () => {
        expect(component.hitSubtitle({ id: 1, name: 'Crocin 500', generic_name: 'Paracetamol', brand_name: 'Crocin' } as any))
            .toBe('Paracetamol (Crocin)');
        expect(component.hitSubtitle({ id: 2, name: 'Essential hypertension', icd10_code: 'I10', icd11_code: 'BA00.Z' } as any))
            .toBe('ICD-11 BA00.Z');
        expect(component.hitSubtitle({ id: 3, name: 'Old entry' } as any)).toBe('');
        expect(component.hitSubtitle({ id: 4, name: 'Paracetamol', generic_name: 'Paracetamol' } as any)).toBe('');
    });

    it('maps add-new validation errors', async () => {
        component.value = ' ';
        await component.addNew();
        component.value = 'x';
        component.createFn = vi.fn().mockRejectedValue(new Error('NAME_REQUIRED'));
        await component.addNew();
        expect(component.error).toMatch(/required/i);
        component.createFn = vi.fn().mockRejectedValue('offline');
        await component.addNew();
        expect(component.error).toMatch(/keep the typed name/i);
        component.ngOnDestroy();
    });

    it('ignores an older search that finishes after a newer query', async () => {
        let resolveOlder: (hits: { id: number; name: string }[]) => void = () => undefined;
        let resolveNewer: (hits: { id: number; name: string }[]) => void = () => undefined;
        const older = new Promise<{ id: number; name: string }[]>((resolve) => {
            resolveOlder = resolve;
        });
        const newer = new Promise<{ id: number; name: string }[]>((resolve) => {
            resolveNewer = resolve;
        });
        let calls = 0;
        component.searchFn = vi.fn().mockImplementation(() => {
            calls += 1;
            return calls === 1 ? older : newer;
        });

        component.value = 'fl';
        component.openList();
        component.value = 'flu';
        component.openList();

        resolveOlder([{ id: 1, name: 'Flower' }]);
        await Promise.resolve();
        expect(component.hits).toEqual([]);

        resolveNewer([{ id: 2, name: 'Influenza' }]);
        await Promise.resolve();
        expect(component.hits).toEqual([{ id: 2, name: 'Influenza' }]);
    });

    const key = (name: string) => ({ key: name, isComposing: false, preventDefault: vi.fn(), stopPropagation: vi.fn() }) as unknown as KeyboardEvent;
    const typed = async (text: string, hits: { id: number; name: string }[]) => {
        vi.useFakeTimers();
        component.searchFn = vi.fn().mockResolvedValue(hits);
        component.onInput(text);
        await vi.advanceTimersByTimeAsync(160);
        vi.useRealTimers();
    };
    const picks = () => {
        const picked = vi.fn();
        component.picked.subscribe(picked);
        return picked;
    };
    const two = [{ id: 1, name: 'Paracetamol 500' }, { id: 2, name: 'Paracetamol 650' }];

    it('never picks or creates on Enter when nothing is highlighted', async () => {
        const picked = picks();
        await typed('xyz', []);
        expect(component.canAdd).toBe(true);
        component.onKeydown(key('Enter'));
        expect(picked).not.toHaveBeenCalled();
        expect(component.createFn).not.toHaveBeenCalled();
        expect(component.value).toBe('xyz');
        expect(component.open).toBe(false);

        await typed('Para', two);
        component.onKeydown(key('Enter'));
        expect(picked).not.toHaveBeenCalled();
    });

    it('moves with the arrows, announces the highlighted choice and picks it with Enter', async () => {
        const picked = picks();
        await typed('Para', two);
        expect(component.activeOptionId).toBeNull();
        component.onKeydown(key('ArrowDown'));
        expect(component.activeOptionId).toBe(`${component.listId}-0`);
        component.onKeydown(key('ArrowUp'));
        // Wraps to the last choice, which is Add new.
        expect(component.activeIndex).toBe(2);
        component.onKeydown(key('ArrowUp'));
        component.onKeydown(key('Enter'));
        expect(picked).toHaveBeenCalledWith(two[1]);
        expect(component.open).toBe(false);
    });

    it('adds a new entry only when it is arrowed to', async () => {
        await typed('Viral fever', []);
        component.onKeydown(key('ArrowDown'));
        component.onKeydown(key('Enter'));
        expect(component.createFn).toHaveBeenCalledWith('Viral fever');
    });

    it('highlights an entry that is exactly what was typed', async () => {
        const picked = picks();
        await typed('paracetamol 650', two);
        expect(component.activeIndex).toBe(1);
        component.onKeydown(key('Enter'));
        expect(picked).toHaveBeenCalledWith(two[1]);
    });

    it('opens with the down arrow and closes on Escape and Tab, keeping the text', async () => {
        component.value = 'Para';
        component.searchFn = vi.fn().mockResolvedValue(two);
        component.onKeydown(key('ArrowDown'));
        expect(component.open).toBe(true);

        const escape = key('Escape');
        component.onKeydown(escape);
        expect(component.open).toBe(false);
        expect(escape.stopPropagation).toHaveBeenCalled();
        expect(component.value).toBe('Para');
        // Closed already: Escape is left for the screen around it.
        const again = key('Escape');
        component.onKeydown(again);
        expect(again.stopPropagation).not.toHaveBeenCalled();

        component.openList();
        const tab = key('Tab');
        component.onKeydown(tab);
        expect(component.open).toBe(false);
        expect(tab.preventDefault).not.toHaveBeenCalled();
    });

    it('closes when focus goes elsewhere, and a late result does not reopen it', async () => {
        let resolve: (hits: { id: number; name: string }[]) => void = () => undefined;
        component.searchFn = vi.fn().mockImplementation(() => new Promise((r) => { resolve = r; }));
        component.value = 'flu';
        component.openList();
        const wrapper = { contains: (node: unknown) => node === 'inside' };
        component.onFocusOut({ relatedTarget: 'inside', currentTarget: wrapper } as any);
        expect(component.open).toBe(true);
        component.onFocusOut({ relatedTarget: null, currentTarget: wrapper } as any);
        resolve([{ id: 1, name: 'Influenza' }]);
        await Promise.resolve();
        expect(component.open).toBe(false);
        expect(component.hits).toEqual([]);
    });

    it('does not open for a value that was loaded', () => {
        component.value = 'Stored diagnosis';
        expect(component.open).toBe(false);
        expect(component.searchFn).not.toHaveBeenCalled();
    });

    it('says when it is still searching or the search failed', async () => {
        component.searchFn = vi.fn().mockReturnValue(new Promise(() => undefined));
        component.value = 'x';
        component.openList();
        expect(component.searching).toBe(true);
        expect(component.canAdd).toBe(false);
        component.searchFn = vi.fn().mockRejectedValue(new Error('offline'));
        component.openList();
        await Promise.resolve();
        await Promise.resolve();
        expect(component.searchFailed).toBe(true);
    });
});
