import { TestBed } from '@angular/core/testing';
import { describe, it, expect, vi } from 'vitest';
import { AllCommunityModule, ModuleRegistry } from 'ag-grid-community';
import { SharedTableComponent } from './table.component';

// The real grid: what is under test is when AG Grid redraws a cell.
global.ResizeObserver = class ResizeObserver {
    observe() { }
    unobserve() { }
    disconnect() { }
};

describe('SharedTableComponent with the real grid', () => {
    it('redraws cells calculated from other fields when a row changes', async () => {
        const fixture = TestBed.createComponent(SharedTableComponent);
        fixture.componentRef.setInput('enableTools', false);
        fixture.componentRef.setInput('pagination', false);
        fixture.componentRef.setInput('columnDefs', [{
            field: 'name',
            // Drawn from the name and from a field the column's value does not include.
            cellRenderer: (p: any) => `<span class="cell">${p.data.name}${p.data.alert ? ' ALERT' : ''}</span>`
        }]);
        const text = () => Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('.cell'))
            .map(cell => cell.textContent).sort();

        fixture.componentRef.setInput('rowData', [{ id: 1, name: 'Asha', alert: false }, { id: 2, name: 'Ravi', alert: false }]);
        fixture.detectChanges();
        await vi.waitFor(() => expect(text()).toEqual(['Asha', 'Ravi']));

        fixture.componentRef.setInput('rowData', [{ id: 1, name: 'Asha', alert: true }, { id: 2, name: 'Ravi', alert: false }]);
        fixture.detectChanges();
        await vi.waitFor(() => expect(text()).toEqual(['Asha ALERT', 'Ravi']));
        fixture.destroy();
    });
});
