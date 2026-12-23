import { Component } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ICellRendererAngularComp } from 'ag-grid-angular';
import { ICellRendererParams } from 'ag-grid-community';

@Component({
  selector: 'app-action-renderer',
  standalone: true,
  imports: [CommonModule],
  template: `
    <div class="flex justify-end gap-3 h-full items-center">
      <button (click)="onEdit()" class="text-gray-500 hover:text-blue-600 transition-colors" title="Edit" [attr.aria-label]="label('Edit')">
        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor" class="w-4 h-4" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="m16.862 4.487 1.687-1.688a1.875 1.875 0 1 1 2.652 2.652L10.582 16.07a4.5 4.5 0 0 1-1.897 1.13L6 18l.8-2.685a4.5 4.5 0 0 1 1.13-1.897l8.932-8.931Zm0 0L19.5 7.125M18 14v4.75A2.25 2.25 0 0 1 15.75 21H5.25A2.25 2.25 0 0 1 3 18.75V8.25A2.25 2.25 0 0 1 5.25 6H10" /></svg>
      </button>
      <button *ngIf="showPermissions" (click)="onPermissions()" class="text-gray-500 hover:text-blue-600 transition-colors" title="Permissions" [attr.aria-label]="label('Permissions')">
        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor" class="w-4 h-4"><path stroke-linecap="round" stroke-linejoin="round" d="M15 7.5a3 3 0 1 1-6 0 3 3 0 0 1 6 0Zm-9 9.75a6 6 0 0 1 6-6h1.5a6 6 0 0 1 5.25 3.12l1.11 2.035a.75.75 0 0 1-.663 1.095H6.75a.75.75 0 0 1-.75-.75v-.5Z" /></svg>
      </button>
      <button *ngIf="canDelete" (click)="onDelete()" class="text-gray-500 hover:text-red-600 transition-colors" [title]="deleteTitle" [attr.aria-label]="label(deleteTitle)">
        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor" class="w-4 h-4" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="m14.74 9-.346 9m-4.788 0L9.26 9m9.968-3.21c.342.052.682.107 1.022.166m-1.022-.165L18.16 19.673a2.25 2.25 0 0 1-2.244 2.077H8.084a2.25 2.25 0 0 1-2.244-2.077L4.772 5.79m14.456 0a48.108 48.108 0 0 0-3.478-.397m-12 .562c.34-.059.68-.114 1.022-.165m0 0a48.11 48.11 0 0 1 3.478-.397m7.5 0v-.916c0-1.18-.91-2.164-2.09-2.201a51.964 51.964 0 0 0-3.32 0c-1.18.037-2.09 1.022-2.09 2.201v.916m7.5 0a48.667 48.667 0 0 0-7.5 0" /></svg>
      </button>
      <span *ngIf="!canDelete" class="text-gray-200 cursor-not-allowed" [title]="deleteDisabledTitle" role="img" [attr.aria-label]="label(deleteDisabledTitle)"><svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor" class="w-4 h-4" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="m14.74 9-.346 9m-4.788 0L9.26 9m9.968-3.21c.342.052.682.107 1.022.166m-1.022-.165L18.16 19.673a2.25 2.25 0 0 1-2.244 2.077H8.084a2.25 2.25 0 0 1-2.244-2.077L4.772 5.79m14.456 0a48.108 48.108 0 0 0-3.478-.397m-12 .562c.34-.059.68-.114 1.022-.165m0 0a48.11 48.11 0 0 1 3.478-.397m7.5 0v-.916c0-1.18-.91-2.164-2.09-2.201a51.964 51.964 0 0 0-3.32 0c-1.18.037-2.09 1.022-2.09 2.201v.916m7.5 0a48.667 48.667 0 0 0-7.5 0" /></svg></span>
      <button *ngIf="canPurge" (click)="onPurge()" class="text-gray-500 hover:text-red-800 transition-colors" title="Purge permanently" [attr.aria-label]="label('Purge permanently')">
        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor" class="w-4 h-4" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="m20.25 7.5-.625 10.632a2.25 2.25 0 0 1-2.247 2.118H6.622a2.25 2.25 0 0 1-2.247-2.118L3.75 7.5m6 4.125 4.5 4.5m0-4.5-4.5 4.5M3.375 7.5h17.25c.621 0 1.125-.504 1.125-1.125v-1.5c0-.621-.504-1.125-1.125-1.125H3.375c-.621 0-1.125.504-1.125 1.125v1.5c0 .621.504 1.125 1.125 1.125Z" /></svg>
      </button>
    </div>
  `,
  styles: []
})
export class ActionRendererComponent implements ICellRendererAngularComp {
  params: any;

  agInit(params: ICellRendererParams): void {
    this.params = params;
  }

  refresh(params: ICellRendererParams): boolean {
    this.params = params;
    return true;
  }

  /** Says which row the button acts on. */
  label(action: string): string {
    const name = this.params?.data?.name;
    return name ? `${action}: ${name}` : action;
  }

  get canDelete(): boolean {
    if (this.params.canDelete) {
      return this.params.canDelete(this.params.data);
    }
    return true;
  }

  get showPermissions(): boolean {
    return typeof this.params.onPermissions === 'function';
  }

  get deleteTitle(): string {
    return this.params.deleteTitle || 'Delete';
  }

  get deleteDisabledTitle(): string {
    return this.params.deleteDisabledTitle || 'Cannot delete this user';
  }

  get canPurge(): boolean {
    if (typeof this.params.onPurge !== 'function') return false;
    if (this.params.canPurge) {
      return this.params.canPurge(this.params.data);
    }
    return true;
  }

  onPurge() {
    if (this.params.onPurge) {
      this.params.onPurge(this.params.data);
    }
  }

  onPermissions() {
    if (this.params.onPermissions) {
      this.params.onPermissions(this.params.data);
    }
  }

  onEdit() {
    if (this.params.onEdit) {
      this.params.onEdit(this.params.data);
    }
  }

  onDelete() {
    if (this.params.onDelete) {
      this.params.onDelete(this.params.data);
    }
  }
}
