import { CommonModule } from '@angular/common';
import { Component, EventEmitter, Input, Output } from '@angular/core';
import { TranslatePipe } from '../../../i18n/t.pipe';

/** Rows a list asks for at a time. */
export const LIST_PAGE_SIZE = 100;

/** How many records match, when a list query returned one page of them. */
export function totalOf(rows: any[]): number {
    return rows?.[0]?.total_count ?? rows?.length ?? 0;
}

/** Says how much of a long list is on screen, so a page is never read as the whole of it. */
@Component({
    selector: 'app-load-more',
    standalone: true,
    imports: [CommonModule, TranslatePipe],
    template: `
      <div *ngIf="total > 0" class="flex flex-wrap items-center justify-between gap-2 mb-2 text-sm text-gray-600" data-testid="load-more">
        <span>{{ 'Showing {shown} of {total}' | t:{ shown: shown, total: total } }}</span>
        <button *ngIf="shown < total" type="button" class="btn btn-sm btn-ghost border border-gray-200 bg-white"
                [disabled]="loading" (click)="more.emit()">{{ 'Load more' | t }}</button>
      </div>
    `
})
export class LoadMoreComponent {
    @Input() shown = 0;
    @Input() total = 0;
    @Input() loading = false;
    @Output() more = new EventEmitter<void>();
}
