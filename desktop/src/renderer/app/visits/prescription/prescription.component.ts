import { Component, Input, Output, EventEmitter, signal, inject } from '@angular/core';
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
    <div class="card bg-base-100 border border-base-200" [class.opacity-70]="disabled">
      <div class="card-body p-3 md:p-4">
        <h3 class="card-title text-sm mb-2">Prescription</h3>
        
        <!-- Header (Desktop Only) -->
        <!-- Column labels aligned to the row grid below so doctors can scan at a glance -->
        <div *ngIf="items().length > 0" class="hidden md:grid grid-cols-12 gap-2 px-1 pb-1 text-[11px] max-md:text-xs font-bold uppercase tracking-wider text-gray-500" aria-hidden="true">
          <div class="md:col-span-3">Medicine</div>
          <div class="md:col-span-1">Form</div>
          <div class="md:col-span-1">Dose</div>
          <div class="md:col-span-1">Route</div>
          <div class="md:col-span-2">Frequency</div>
          <div class="md:col-span-2">Duration</div>
          <div class="md:col-span-2">Instructions</div>
        </div>

        <div class="grid grid-cols-12 gap-2 mb-3 md:mb-2 items-start md:items-center bg-gray-50 md:bg-transparent p-3 md:p-0 rounded-lg md:rounded-none relative border md:border-none border-gray-100"
             *ngFor="let item of items(); let i = index; trackBy: trackByLine">
          
          <!-- Mobile Delete (Absolute Top Right) -->
          <button type="button" class="md:hidden absolute top-1 right-1 btn btn-xs btn-ghost text-error" (click)="remove(i)" [disabled]="disabled" aria-label="Remove medicine">
              <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" class="w-3.5 h-3.5"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18 18 6M6 6l12 12" /></svg>
          </button>

          <!-- 1. Medicine (Full Width on Mobile) -->
          <div class="col-span-12 md:col-span-3">
            <span class="text-xs text-gray-500 md:hidden font-bold">Medicine</span>
            <app-catalog-typeahead
              [value]="item.medicine"
              [disabled]="disabled"
              [placeholder]="'Medicine Name'"
              [testId]="'rx-medicine-' + i"
              [searchFn]="searchMedicines"
              [createFn]="createMedicine"
              (valueChange)="onMedicineTyped(i, $event)"
              (picked)="onMedicinePicked(i, $event)">
            </app-catalog-typeahead>
            <span *ngIf="isFreeText(item)" class="badge badge-ghost badge-xs mt-1" [attr.data-testid]="'rx-free-text-' + i"
                  title="Not matched to the medicine catalog">Free text</span>
          </div>

          <!-- 2. Form (1/3 Mobile) -->
          <div class="col-span-4 md:col-span-1">
             <span class="text-xs text-gray-500 md:hidden">Form</span>
             <select [(ngModel)]="item.form" (ngModelChange)="emitChange()" [disabled]="disabled" aria-label="Dosage form" class="select select-bordered select-sm w-full px-1">
               <option value="Tab">Tab</option>
               <option value="Cap">Cap</option>
               <option value="Syr">Syr</option>
               <option value="Inj">Inj</option>
               <option value="Oint">Oint</option>
               <option value="Drop">Drop</option>
             </select>
          </div>

          <!-- 3. Dosage (1/3 Mobile) -->
           <div class="col-span-4 md:col-span-1">
            <span class="text-xs text-gray-500 md:hidden">Dose</span>
            <input type="text" placeholder="500mg" aria-label="Dosage"
                   [(ngModel)]="item.dosage" (ngModelChange)="emitChange()"
                   [disabled]="disabled"
                   class="input input-bordered input-sm w-full px-1" />
          </div>

          <!-- 4. Route (1/3 Mobile) -->
          <div class="col-span-4 md:col-span-1">
             <span class="text-xs text-gray-500 md:hidden">Route</span>
             <select [(ngModel)]="item.route" (ngModelChange)="emitChange()" [disabled]="disabled" aria-label="Route of administration" class="select select-bordered select-sm w-full px-1">
               <option value="Oral">Oral</option>
               <option value="IV">IV</option>
               <option value="IM">IM</option>
               <option value="SC">SC</option>
               <option value="Topical">Topical</option>
             </select>
          </div>

          <!-- 5. Frequency (1/2 Mobile): free text with lens-labeled suggestions.
               Typed Latin folds to canonical on change; unknowns pass through. -->
          <div class="col-span-6 md:col-span-2">
            <span class="text-xs text-gray-500 md:hidden">Frequency</span>
            <input type="text" placeholder="1-0-1 or BID" aria-label="Frequency"
                   [(ngModel)]="item.frequency" (ngModelChange)="onFrequencyTyped(i, item.frequency)"
                   [disabled]="disabled" list="frequency-suggestions"
                   class="input input-bordered input-sm w-full" />
            <datalist id="frequency-suggestions">
              <option *ngFor="let f of frequencies" [value]="f">{{ frequencyLabel(f) }}</option>
            </datalist>
          </div>

          <!-- 6. Duration (1/2 Mobile) -->
          <div class="col-span-6 md:col-span-2">
            <span class="text-xs text-gray-500 md:hidden">Duration</span>
            <input type="text" placeholder="3 days" aria-label="Duration"
                   [(ngModel)]="item.duration" (ngModelChange)="emitChange()"
                   [disabled]="disabled"
                   class="input input-bordered input-sm w-full" />
          </div>

          <!-- 7. Instruction (Full Mobile) + Desktop Delete -->
          <div class="col-span-12 md:col-span-2 flex gap-1 items-end">
            <div class="w-full">
                <span class="text-xs text-gray-500 md:hidden">Instruction</span>
                <select [(ngModel)]="item.instruction" (ngModelChange)="emitChange()" [disabled]="disabled" aria-label="Instructions" class="select select-bordered select-sm w-full px-1">
                    <option value="After Food">After Food</option>
                    <option value="Before Food">Before Food</option>
                    <option value="With Food">With Food</option>
                    <option value="Empty Stomach">Empty Stomach</option>
                </select>
            </div>
            
            <button type="button" class="hidden md:flex btn btn-sm btn-square btn-ghost text-error" (click)="remove(i)" [disabled]="disabled" aria-label="Remove medicine">
              <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" class="w-4 h-4"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18 18 6M6 6l12 12" /></svg>
            </button>
          </div>

          <!-- 8. Dispense: quantity (worked out from the course when blank) and refills -->
          <div class="col-span-6 md:col-span-2 md:col-start-4 flex items-center gap-1">
            <span class="text-xs text-gray-500 shrink-0">Qty</span>
            <input type="number" min="0" step="1" aria-label="Quantity to dispense" [attr.data-testid]="'rx-quantity-' + i"
                   [ngModel]="item.quantity_derived ? null : item.quantity" (ngModelChange)="onQuantityTyped(i, $event)"
                   [placeholder]="quantityHint(item)" [disabled]="disabled"
                   class="input input-bordered input-xs w-full" />
          </div>
          <div class="col-span-6 md:col-span-2 flex items-center gap-1">
            <span class="text-xs text-gray-500 shrink-0">Refills</span>
            <input type="number" min="0" [max]="maxRefills" step="1" aria-label="Refills" [attr.data-testid]="'rx-refills-' + i"
                   [(ngModel)]="item.refills" (ngModelChange)="emitChange()" placeholder="0" [disabled]="disabled"
                   class="input input-bordered input-xs w-full" />
          </div>
          <p *ngIf="!disabled && issuesFor(i).length" class="col-span-12 md:col-span-6 text-xs text-amber-700" [attr.data-testid]="'rx-issues-' + i">
            {{ issuesFor(i).join('; ') }}
          </p>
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
