import { Component, Input, Output, EventEmitter, ElementRef, HostListener, signal, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { CatalogTypeaheadComponent } from '../../shared/components/catalog-typeahead/catalog-typeahead.component';
import { DataService } from '../../services/api.service';
import { PracticeProfileService } from '../../services/practice-profile.service';
import { frequencyLatin, parseFrequency } from '../../../../shared/clinical-timing';
import { finalizeRxLines, isBlankRxLine, MAX_REFILLS, suggestedQuantity } from '../../../../shared/prescription-order';

function blankLine() {
  return { medicine: '', form: 'Tab', dosage: '', route: 'Oral', frequency: '1-0-1', duration: '3 days', instruction: 'After Food' };
}

@Component({
  selector: 'app-prescription',
  standalone: true,
  imports: [CommonModule, FormsModule, CatalogTypeaheadComponent],
  template: `
    <div class="card bg-base-100 border border-base-200 md:border-0 md:bg-transparent md:rounded-none" [class.opacity-70]="disabled">
      <div class="card-body p-3 md:p-0">
        <h3 class="card-title text-sm mb-2">Prescription</h3>

        <!-- With room for it, one plain table: a row of headings, a row per
             medicine. Otherwise (phones, narrow windows) a labelled card each. -->
        <div class="rx-table">
          <div *ngIf="items().length > 0" class="rx-head hidden border-b border-gray-200 pb-1 text-xs font-semibold text-gray-600" aria-hidden="true">
            <div class="rx-medicine">Medicine</div>
            <div class="rx-form">Form</div>
            <div class="rx-dose">Dose</div>
            <div class="rx-route">Route</div>
            <div class="rx-frequency">Frequency</div>
            <div class="rx-duration">Duration</div>
            <div class="rx-instruction">Instructions</div>
            <div class="rx-quantity">Qty</div>
            <div class="rx-refills">Refills</div>
          </div>

          <div class="rx-row grid grid-cols-12 gap-2 mb-3 items-start bg-gray-50 p-3 rounded-lg relative border border-gray-100"
               *ngFor="let item of items(); let i = index; trackBy: trackByLine"
               role="group" [attr.aria-label]="'Medicine ' + (i + 1)" [attr.data-rx-row]="i"
               (focusout)="onRowFocusOut(i, $event)">

            <!-- Card: delete, top right -->
            <button type="button" class="rx-card-remove absolute top-1 right-1 btn btn-xs btn-ghost text-error" (click)="remove(i)" [disabled]="disabled" aria-label="Remove medicine">
                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" class="w-3.5 h-3.5"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18 18 6M6 6l12 12" /></svg>
            </button>

            <div class="rx-medicine col-span-12 min-w-0">
              <span class="rx-label text-xs text-gray-500 font-bold">Medicine</span>
              <app-catalog-typeahead
                [value]="item.medicine"
                [disabled]="disabled"
                [placeholder]="'Medicine Name'"
                [multiline]="true"
                [testId]="'rx-medicine-' + i"
                [searchFn]="searchMedicines"
                [createFn]="createMedicine"
                (valueChange)="onMedicineTyped(i, $event)"
                (picked)="onMedicinePicked(i, $event); focusAfterPick(i)">
              </app-catalog-typeahead>
              <span *ngIf="isFreeText(item)" class="badge badge-ghost badge-xs mt-1" [attr.data-testid]="'rx-free-text-' + i"
                    title="Not matched to the medicine catalog">Free text</span>
            </div>

            <div class="rx-form col-span-4">
               <span class="rx-label text-xs text-gray-500">Form</span>
               <select [(ngModel)]="item.form" (ngModelChange)="emitChange()" [disabled]="disabled" aria-label="Dosage form" class="select select-bordered select-sm w-full px-1">
                 <option value="Tab">Tab</option>
                 <option value="Cap">Cap</option>
                 <option value="Syr">Syr</option>
                 <option value="Inj">Inj</option>
                 <option value="Oint">Oint</option>
                 <option value="Drop">Drop</option>
               </select>
            </div>

             <div class="rx-dose col-span-4">
              <span class="rx-label text-xs text-gray-500">Dose</span>
              <input type="text" placeholder="500mg" aria-label="Dosage" data-rx="dosage"
                     [(ngModel)]="item.dosage" (ngModelChange)="emitChange()"
                     [disabled]="disabled"
                     class="input input-bordered input-sm w-full px-1" />
            </div>

            <div class="rx-route col-span-4">
               <span class="rx-label text-xs text-gray-500">Route</span>
               <select [(ngModel)]="item.route" (ngModelChange)="emitChange()" [disabled]="disabled" aria-label="Route of administration" class="select select-bordered select-sm w-full px-1">
                 <option value="Oral">Oral</option>
                 <option value="IV">IV</option>
                 <option value="IM">IM</option>
                 <option value="SC">SC</option>
                 <option value="Topical">Topical</option>
               </select>
            </div>

            <!-- Frequency: free text with lens-labeled suggestions.
                 Typed Latin folds to canonical on change; unknowns pass through. -->
            <div class="rx-frequency col-span-6">
              <span class="rx-label text-xs text-gray-500">Frequency</span>
              <input type="text" placeholder="1-0-1 or BID" aria-label="Frequency" data-rx="frequency"
                     [(ngModel)]="item.frequency" (ngModelChange)="onFrequencyTyped(i, item.frequency)"
                     [disabled]="disabled" list="frequency-suggestions"
                     class="input input-bordered input-sm w-full" />
              <datalist id="frequency-suggestions">
                <option *ngFor="let f of frequencies" [value]="f">{{ frequencyLabel(f) }}</option>
              </datalist>
            </div>

            <div class="rx-duration col-span-6">
              <span class="rx-label text-xs text-gray-500">Duration</span>
              <input type="text" placeholder="3 days" aria-label="Duration" data-rx="duration"
                     [(ngModel)]="item.duration" (ngModelChange)="emitChange()"
                     [disabled]="disabled"
                     class="input input-bordered input-sm w-full" />
            </div>

            <div class="rx-instruction col-span-12">
              <span class="rx-label text-xs text-gray-500">Instruction</span>
              <select [(ngModel)]="item.instruction" (ngModelChange)="emitChange()" [disabled]="disabled" aria-label="Instructions" class="select select-bordered select-sm w-full px-1">
                  <option value="After Food">After Food</option>
                  <option value="Before Food">Before Food</option>
                  <option value="With Food">With Food</option>
                  <option value="Empty Stomach">Empty Stomach</option>
              </select>
            </div>

            <!-- Dispense: quantity (worked out from the course when blank) and refills -->
            <div class="rx-quantity col-span-6 flex items-center gap-1">
              <span class="rx-label text-xs text-gray-500 shrink-0">Qty</span>
              <input type="number" min="0" step="1" aria-label="Quantity to dispense" [attr.data-testid]="'rx-quantity-' + i"
                     [ngModel]="item.quantity_derived ? null : item.quantity" (ngModelChange)="onQuantityTyped(i, $event)"
                     [placeholder]="quantityHint(item)" [disabled]="disabled"
                     class="input input-bordered input-xs md:input-sm w-full" />
            </div>
            <div class="rx-refills col-span-6 flex items-center gap-1">
              <span class="rx-label text-xs text-gray-500 shrink-0">Refills</span>
              <input type="number" min="0" [max]="maxRefills" step="1" aria-label="Refills" [attr.data-testid]="'rx-refills-' + i"
                     [(ngModel)]="item.refills" (ngModelChange)="emitChange()" placeholder="0" [disabled]="disabled"
                     (keydown.enter)="onLastFieldEnter(i, $event)"
                     class="input input-bordered input-xs md:input-sm w-full" />
            </div>

            <div class="rx-remove hidden">
              <button type="button" class="btn btn-sm btn-square btn-ghost text-error" (click)="remove(i)" [disabled]="disabled" aria-label="Remove medicine">
                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" class="w-4 h-4"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18 18 6M6 6l12 12" /></svg>
              </button>
            </div>

            <p *ngIf="showsIssues(i)" class="rx-issues col-span-12 text-xs text-amber-700" [attr.data-testid]="'rx-issues-' + i">
              {{ issuesFor(i).join('; ') }}
            </p>
          </div>
        </div>

        <div class="flex justify-between mt-2">
           <button type="button" class="btn btn-sm btn-ghost gap-2 text-blue-600 hover:bg-blue-50" (click)="add()" [disabled]="disabled">
            + Add Medicine
          </button>
        </div>
      </div>
    </div>
  `
})
export class PrescriptionComponent {
  private readonly dataService = inject(DataService, { optional: true });
  private readonly profileService = inject(PracticeProfileService, { optional: true });
  private readonly host = inject(ElementRef, { optional: true }) as ElementRef<HTMLElement> | null;

  // Missing fields are named once the doctor has left a line, or tried to finish.
  private readonly leftLines = new Set<number>();
  private pendingLeft = new Set<number>();
  private pointerDown = false;
  private showAll = false;

  /** Canonical schedule values; labels follow the profile lens. */
  readonly frequencies = ['1-0-1', '1-1-1', '1-0-0', '0-0-1', '0-1-0', 'SOS', 'STAT'];

  frequencyLabel(canonical: string): string {
    const mode = this.profileService?.mode() || 'india_abdm';
    const latin = frequencyLatin(canonical);
    if (mode === 'international' && latin !== canonical) return `${latin} (${canonical})`;
    if (mode !== 'international' && latin !== canonical) return `${canonical} (${latin})`;
    return canonical;
  }

  /**
   * The open visit's stored lines. An empty list clears the rows: without
   * that, the next patient would inherit the previous patient's medicines.
   */
  @Input() set initialData(value: any[]) {
    if (!value) return;
    // Our own lines coming back after an edit are not another prescription.
    if (value !== this.items()) this.forgetLeftLines();
    this.items.set(value.length > 0 ? value : [blankLine()]);
  }
  @Input() disabled = false;
  @Output() changed = new EventEmitter<any[]>();

  readonly maxRefills = MAX_REFILLS;

  items = signal<any[]>([blankLine()]);

  searchMedicines = (query: string) => this.dataService
    ? this.dataService.invoke('searchMedicines', query)
    : Promise.resolve([]);

  createMedicine = (name: string) => this.dataService
    ? this.dataService.invoke('createMedicine', { name })
    : Promise.resolve({ id: 0, name });

  trackByLine(index: number): number {
    // Identity-stable rows: patchLine() replaces the line object on every
    // keystroke, so without this Angular recreates the row DOM (and the
    // typeahead input inside it) and the field loses focus after one char.
    return index;
  }

  add() {
    if (this.disabled) return;
    this.items.update(list => [...list, blankLine()]);
    this.emitChange();
  }

  remove(index: number) {
    if (this.disabled) return;
    const later = [...this.leftLines].filter((i) => i !== index).map((i) => i > index ? i - 1 : i);
    this.leftLines.clear();
    later.forEach((i) => this.leftLines.add(i));
    this.items.update(list => list.filter((_, i) => i !== index));
    this.emitChange();
  }

  emitChange() {
    if (this.disabled) return;
    // Normalize schedules on the way out (issue #52): typed Latin,
    // presets, and imports all fold to canonical; unknowns pass through.
    const normalized = this.items().map((item) => {
      const raw = item?.frequency;
      // Empty stays empty: never fabricate a schedule for a blank line.
      if (raw == null || String(raw).trim() === '') return item;
      const folded = parseFrequency(raw);
      return folded === raw ? item : { ...item, frequency: folded };
    });
    if (normalized.some((line, i) => line.frequency !== this.items()[i]?.frequency)) {
      this.items.set(normalized);
    }
    this.changed.emit(this.items());
  }

  onMedicineTyped(index: number, name: string) {
    // A name typed over a picked one no longer matches the catalog row, and
    // the strength belonged to that medicine.
    const current = this.items()[index];
    const unlinked = current?.medicine_id != null && name !== current.medicine
      ? { medicine_id: null, generic_name: null, brand_name: null, dosage: '' }
      : {};
    this.patchLine(index, { medicine: name, ...unlinked });
  }

  onQuantityTyped(index: number, value: unknown) {
    const blank = value == null || String(value).trim() === '';
    this.patchLine(index, { quantity: blank ? null : Number(value), quantity_derived: false });
  }

  /** Free text: a medicine typed in but never picked from (or added to) the catalog. */
  isFreeText(item: any): boolean {
    return !!String(item?.medicine || '').trim() && !(Number(item?.medicine_id) > 0);
  }

  quantityHint(item: any): string {
    const suggested = suggestedQuantity(item);
    return suggested == null ? '—' : `${suggested} (auto)`;
  }

  /** What would stop this line from being issued, for a hint under the row. */
  issuesFor(index: number): string[] {
    const line = this.items()[index];
    if (!line || isBlankRxLine(line)) return [];
    return finalizeRxLines([line]).issues.map((issue) => issue.message);
  }

  /** Called when finishing was stopped: every incomplete line says why. */
  revealIssues(): void {
    this.showAll = true;
  }

  showsIssues(index: number): boolean {
    return !this.disabled && (this.showAll || this.leftLines.has(index)) && this.issuesFor(index).length > 0;
  }

  onRowFocusOut(index: number, event: FocusEvent): void {
    const next = event.relatedTarget as Node | null;
    if (next && (event.currentTarget as HTMLElement).contains(next)) return;
    // A message appearing mid-click would move what is being clicked.
    if (this.pointerDown) this.pendingLeft.add(index);
    else this.leftLines.add(index);
  }

  @HostListener('document:pointerdown')
  onPointerDown(): void {
    this.pointerDown = true;
  }

  @HostListener('document:pointerup')
  @HostListener('document:pointercancel')
  onPointerUp(): void {
    this.pointerDown = false;
    if (!this.pendingLeft.size) return;
    setTimeout(() => {
      this.pendingLeft.forEach((i) => this.leftLines.add(i));
      this.pendingLeft.clear();
    });
  }

  private forgetLeftLines(): void {
    this.leftLines.clear();
    this.pendingLeft.clear();
    this.showAll = false;
  }

  /** After picking a medicine, go on to its first empty required field, else its dose. */
  focusAfterPick(index: number): void {
    // Phones keep their keyboard closed until a field is tapped.
    if (typeof window.matchMedia === 'function' && !window.matchMedia('(min-width: 768px)').matches) return;
    const line = this.items()[index];
    const field = ['dosage', 'frequency', 'duration'].find((name) => !String(line?.[name] ?? '').trim()) ?? 'dosage';
    setTimeout(() => this.focusIn(index, `[data-rx="${field}"]`));
  }

  /** Enter in the last field of a complete line starts the next medicine. */
  onLastFieldEnter(index: number, event: Event): void {
    event.preventDefault();
    const line = this.items()[index];
    if (this.disabled || !line || isBlankRxLine(line) || this.issuesFor(index).length) return;
    const last = this.items()[this.items().length - 1];
    if (!isBlankRxLine(last)) this.add();
    const next = this.items().length - 1;
    setTimeout(() => this.focusIn(next, '.rx-medicine textarea'));
  }

  private focusIn(index: number, selector: string): void {
    this.host?.nativeElement.querySelector<HTMLElement>(`[data-rx-row="${index}"] ${selector}`)?.focus();
  }

  onFrequencyTyped(index: number, value: string) {
    this.patchLine(index, { frequency: value });
  }

  onMedicinePicked(index: number, hit: any) {
    // Never carry one medicine's strength to another. A dose typed for this
    // medicine, or before any was picked, stays.
    const linked = this.items()[index]?.medicine_id;
    const dosage = linked != null && linked !== hit.id ? '' : this.items()[index]?.dosage ?? '';
    this.patchLine(index, {
      medicine: hit.name,
      medicine_id: hit.id ?? null,
      generic_name: hit.generic_name || null,
      brand_name: hit.brand_name || null,
      form: hit.form || this.items()[index]?.form || 'Tab',
      dosage: hit.dosage || dosage,
      route: hit.route || this.items()[index]?.route || 'Oral',
      frequency: hit.frequency || this.items()[index]?.frequency || '1-0-1',
      duration: hit.duration || this.items()[index]?.duration || '3 days',
      instruction: hit.instruction || this.items()[index]?.instruction || 'After Food'
    });
  }

  private patchLine(index: number, patch: Record<string, unknown>) {
    if (this.disabled) return;
    this.items.update((list) => list.map((item, i) => i === index ? { ...item, ...patch } : item));
    this.emitChange();
  }
}
