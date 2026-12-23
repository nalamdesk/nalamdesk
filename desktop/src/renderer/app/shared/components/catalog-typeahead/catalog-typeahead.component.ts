import { AfterViewChecked, Component, ElementRef, EventEmitter, Input, OnDestroy, Output, ViewChild } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { TranslatePipe } from '../../../i18n/t.pipe';

export interface CatalogPick {
    id: number;
    name: string;
    [key: string]: any;
}

let nextListId = 0;

/**
 * A search box with a list, following the usual combobox pattern: arrows move,
 * Enter picks what is highlighted, Escape and Tab close and keep the typed
 * text. Nothing is highlighted until an arrow key is pressed or the typed text
 * is exactly one entry, so Enter never picks by accident.
 */
@Component({
    selector: 'app-catalog-typeahead',
    standalone: true,
    imports: [CommonModule, FormsModule, TranslatePipe],
    template: `
    <div class="relative" (focusout)="onFocusOut($event)">
      <input *ngIf="!multiline" type="text"
             role="combobox" aria-autocomplete="list" autocomplete="off"
             [attr.aria-expanded]="open && !disabled" [attr.aria-controls]="open && !disabled ? listId : null"
             [attr.aria-activedescendant]="activeOptionId" [attr.aria-label]="label || placeholder || null"
             [ngModel]="value"
             (ngModelChange)="onInput($event)"
             (keydown)="onKeydown($event)"
             [placeholder]="placeholder"
             [disabled]="disabled"
             [attr.data-testid]="testId"
             class="w-full p-2 border border-gray-300 rounded focus:ring-2 focus:ring-blue-500 outline-none font-medium" />
      <!-- One line that grows, so a long name can be read in full. -->
      <textarea #area *ngIf="multiline" rows="1"
             role="combobox" aria-autocomplete="list" autocomplete="off"
             [attr.aria-expanded]="open && !disabled" [attr.aria-controls]="open && !disabled ? listId : null"
             [attr.aria-activedescendant]="activeOptionId" [attr.aria-label]="label || placeholder || null"
             [ngModel]="value"
             (ngModelChange)="onInput($event)"
             (keydown)="onKeydown($event)"
             [placeholder]="placeholder"
             [disabled]="disabled"
             [attr.data-testid]="testId"
             class="block w-full resize-none overflow-hidden p-2 leading-5 border border-gray-300 rounded focus:ring-2 focus:ring-blue-500 outline-none font-medium"></textarea>
      <div *ngIf="open && !disabled" (mousedown)="$event.preventDefault()"
           class="absolute left-0 z-30 mt-1 w-full md:w-max md:min-w-full md:max-w-[28rem] bg-white border border-gray-200 rounded shadow-lg max-h-48 overflow-y-auto">
        <div role="listbox" [id]="listId" [attr.aria-label]="label || placeholder || null">
          <button type="button" role="option" tabindex="-1" *ngFor="let hit of hits; let i = index"
                  [id]="listId + '-' + i" [attr.aria-selected]="activeIndex === i"
                  class="block w-full text-left px-3 py-2 text-sm hover:bg-blue-50" [class.bg-blue-100]="activeIndex === i"
                  (click)="pick(hit)">
            <span class="block font-medium text-gray-800">{{ hit.name }}</span>
            <span *ngIf="hitSubtitle(hit)" class="block text-xs text-gray-500 truncate">{{ hitSubtitle(hit) }}</span>
          </button>
          <button type="button" role="option" tabindex="-1" *ngIf="canAdd"
                  [id]="listId + '-' + hits.length" [attr.aria-selected]="activeIndex === hits.length"
                  class="block w-full text-left px-3 py-2 text-sm text-blue-700 hover:bg-blue-50 font-medium" [class.bg-blue-100]="activeIndex === hits.length"
                  (click)="addNew()">+ Add new “{{ value.trim() }}”</button>
        </div>
        <div *ngIf="searching && hits.length === 0" role="status" class="px-3 py-2 text-xs text-gray-500">{{ 'Searching…' | t }}</div>
        <div *ngIf="searchFailed" role="status" class="px-3 py-2 text-xs text-red-600">{{ 'Search failed. You can keep the typed name.' | t }}</div>
        <div *ngIf="!searching && !searchFailed && hits.length === 0 && !canAdd" role="status" class="px-3 py-2 text-xs text-gray-500">No matching catalog entries</div>
      </div>
      <p *ngIf="error" class="text-xs text-red-600 mt-1">{{ error }}</p>
    </div>
  `
})
export class CatalogTypeaheadComponent implements OnDestroy, AfterViewChecked {
    // Set from outside (another patient or visit): the open list is for the old value.
    @Input() set value(next: string) {
        if (next === this.text) return;
        this.text = next;
        this.closeList();
    }
    get value(): string { return this.text; }
    @Input() placeholder = '';
    /** Accessible name, when the placeholder is not one. */
    @Input() label = '';
    /** Wraps a long value onto more lines instead of cutting it off. */
    @Input() multiline = false;
    @Input() set disabled(next: boolean) {
        this.isDisabled = next;
        if (next) this.closeList();
    }
    get disabled(): boolean { return this.isDisabled; }
    @Input() testId = 'catalog-typeahead';
    @Input() searchFn?: (query: string) => Promise<CatalogPick[]>;
    @Input() createFn?: (name: string) => Promise<CatalogPick>;
    @Output() valueChange = new EventEmitter<string>();
    @Output() picked = new EventEmitter<CatalogPick>();
    @ViewChild('area') private area?: ElementRef<HTMLTextAreaElement>;

    hits: CatalogPick[] = [];
    open = false;
    error = '';
    activeIndex = -1;
    searching = false;
    searchFailed = false;
    readonly listId = `catalog-list-${++nextListId}`;
    private timer: ReturnType<typeof setTimeout> | null = null;
    private searchGeneration = 0;
    private text = '';
    private isDisabled = false;
    private sizedFor = '';

    get activeOptionId(): string | null {
        return this.open && !this.disabled && this.activeIndex >= 0 ? `${this.listId}-${this.activeIndex}` : null;
    }

    ngOnDestroy(): void {
        if (this.timer) clearTimeout(this.timer);
        this.searchGeneration += 1;
    }

    ngAfterViewChecked(): void {
        const el = this.area?.nativeElement;
        if (!el) return;
        const key = `${el.clientWidth}|${el.value}`;
        if (key === this.sizedFor) return;
        this.sizedFor = key;
        el.style.height = 'auto';
        if (el.scrollHeight) el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
    }

    /** Lists matches for the current text; typing does this, as does the down arrow. */
    openList(): void {
        if (this.disabled) return;
        this.open = true;
        this.activeIndex = -1;
        this.searching = !!this.searchFn;
        void this.search(this.value);
    }

    onInput(next: string): void {
        // A medicine name is one line, even when it wraps: pasted breaks become spaces.
        const clean = next.replace(/[\r\n]+/g, ' ');
        this.text = clean;
        this.valueChange.emit(clean);
        this.error = '';
        this.open = true;
        this.activeIndex = -1;
        this.searching = !!this.searchFn;
        this.searchFailed = false;
        if (this.timer) clearTimeout(this.timer);
        this.timer = setTimeout(() => void this.search(clean), 150);
    }

    onKeydown(event: KeyboardEvent): void {
        if (event.isComposing || this.disabled) return;
        switch (event.key) {
            case 'ArrowDown':
            case 'ArrowUp':
                event.preventDefault();
                if (!this.open) this.openList();
                else this.move(event.key === 'ArrowDown' ? 1 : -1);
                break;
            case 'Enter': {
                if (this.multiline) event.preventDefault();
                if (!this.open) return;
                event.preventDefault();
                const hit = this.hits[this.activeIndex];
                if (hit) this.pick(hit);
                else if (this.activeIndex === this.hits.length && this.canAdd) void this.addNew();
                else this.dismiss();
                break;
            }
            case 'Escape':
                if (!this.open) return;
                // Closes the list only, not a dialog or panel around it.
                event.preventDefault();
                event.stopPropagation();
                this.dismiss();
                break;
            case 'Tab':
                this.dismiss();
                break;
        }
    }

    onFocusOut(event: FocusEvent): void {
        const next = event.relatedTarget as Node | null;
        if (next && (event.currentTarget as HTMLElement).contains(next)) return;
        this.dismiss();
    }

    pick(hit: CatalogPick): void {
        this.dismiss();
        this.text = hit.name;
        this.valueChange.emit(hit.name);
        this.picked.emit(hit);
    }

    private move(step: number): void {
        const count = this.hits.length + (this.canAdd ? 1 : 0);
        if (count === 0) return;
        this.activeIndex = this.activeIndex < 0
            ? (step > 0 ? 0 : count - 1)
            : (this.activeIndex + step + count) % count;
        const id = `${this.listId}-${this.activeIndex}`;
        setTimeout(() => document.getElementById(id)?.scrollIntoView?.({ block: 'nearest' }));
    }

    /** Closes the list and drops any search still on its way; the text stays. */
    private dismiss(): void {
        if (this.timer) clearTimeout(this.timer);
        this.searchGeneration += 1;
        this.open = false;
        this.hits = [];
        this.activeIndex = -1;
        this.searching = false;
        this.searchFailed = false;
    }

    /**
     * Second-line hint for enriched rows (issue #56 PR-B): generic plus
     * brand for medicines, ICD codes for conditions. Plain rows (free-text
     * history, uncoded entries) show no subtitle.
     */
    hitSubtitle(hit: CatalogPick): string {
        const parts: string[] = [];
        const name = String(hit?.name || '').trim().toLowerCase();
        const generic = String(hit?.['generic_name'] || '').trim();
        const brand = String(hit?.['brand_name'] || '').trim();
        if (generic && generic.toLowerCase() !== name) {
            parts.push(brand && brand.toLowerCase() !== generic.toLowerCase() ? `${generic} (${brand})` : generic);
        } else if (brand && brand.toLowerCase() !== name) {
            parts.push(`Brand: ${brand}`);
        }
        const icd11 = String(hit?.['icd11_code'] || '').trim();
        const icd10 = String(hit?.['icd10_code'] || '').trim();
        if (icd11) parts.push(`ICD-11 ${icd11}`);
        else if (icd10) parts.push(`ICD-10 ${icd10}`);
        return parts.join(' · ');
    }

    async addNew(): Promise<void> {
        if (!this.createFn || !this.value.trim()) return;
        try {
            const created = await this.createFn(this.value.trim());
            this.pick(created);
        } catch (error) {
            this.error = this.createError(error);
        }
    }

    get canAdd(): boolean {
        const typed = this.value.trim().toLowerCase();
        // Not while searching: the entry may be about to appear.
        if (!typed || !this.createFn || this.searching) return false;
        return !this.hits.some((hit) => hit.name.trim().toLowerCase() === typed);
    }

    private async search(query: string): Promise<void> {
        if (!this.searchFn) return;
        const generation = ++this.searchGeneration;
        this.searching = true;
        try {
            const hits = await this.searchFn(query);
            if (generation !== this.searchGeneration) return;
            this.hits = hits;
            this.searching = false;
            this.searchFailed = false;
            this.highlightExact();
        } catch {
            if (generation !== this.searchGeneration) return;
            this.hits = [];
            this.searching = false;
            this.searchFailed = true;
        }
    }

    private highlightExact(): void {
        const typed = this.value.trim().toLowerCase();
        const exact = this.hits.map((hit) => hit.name.trim().toLowerCase() === typed);
        const first = exact.indexOf(true);
        this.activeIndex = typed && first >= 0 && first === exact.lastIndexOf(true) ? first : -1;
    }

    private closeList(): void {
        this.dismiss();
        this.error = '';
    }

    private createError(error: unknown): string {
        const message = error instanceof Error ? error.message : (typeof error === 'string' ? error : '');
        if (/NAME_REQUIRED/i.test(message)) return 'Name is required.';
        if (/DUPLICATE_ACTIVE_NAME/i.test(message)) return 'That name is already in the catalog.';
        return 'Could not add this catalog entry. You can keep the typed name.';
    }
}
