import { Injectable, signal, computed } from '@angular/core';

export interface DialogOptions {
    title: string;
    message: string;
    type?: 'info' | 'success' | 'warning' | 'error' | 'confirm';
    confirmText?: string;
    cancelText?: string;
    icon?: boolean;
    /** Label of a password field; `askPassword` returns what is typed in it. */
    passwordLabel?: string;
}

@Injectable({
    providedIn: 'root'
})
export class DialogService {
    private _isOpen = signal(false);
    private _options = signal<DialogOptions>({ title: '', message: '' });

    // Expose read-only signals
    isOpen = this._isOpen.asReadonly();
    options = this._options.asReadonly();

    private resolveRef: ((result: boolean) => void) | null = null;
    private password = '';

    /**
     * Opens the universal dialog and returns a promise that resolves 
     * to true if confirmed, false if cancelled/closed.
     */
    open(opts: DialogOptions): Promise<boolean> {
        this._options.set({
            icon: true,
            confirmText: 'OK',
            cancelText: 'Cancel',
            type: 'info',
            ...opts
        });
        this._isOpen.set(true);

        return new Promise<boolean>((resolve) => {
            this.resolveRef = resolve;
        });
    }

    /** Asks for a password; null if the person cancels or types nothing. */
    async askPassword(opts: DialogOptions & { passwordLabel: string }): Promise<string | null> {
        this.password = '';
        const confirmed = await this.open({ confirmText: 'Continue', ...opts, type: 'confirm' });
        const typed = this.password;
        this.password = '';
        return confirmed && typed ? typed : null;
    }

    typePassword(value: string): void {
        this.password = value;
    }

    confirm() {
        this._isOpen.set(false);
        if (this.resolveRef) {
            this.resolveRef(true);
            this.resolveRef = null;
        }
    }

    close() {
        this._isOpen.set(false);
        if (this.resolveRef) {
            this.resolveRef(false);
            this.resolveRef = null;
        }
    }
}
