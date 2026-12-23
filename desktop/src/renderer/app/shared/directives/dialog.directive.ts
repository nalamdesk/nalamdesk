import { AfterViewInit, Directive, ElementRef, EventEmitter, Input, OnDestroy, OnInit, Output, inject } from '@angular/core';
import { DialogService } from '../services/dialog.service';
import { I18nService } from '../../i18n/i18n.service';

type Field = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;

const FOCUSABLE = 'a[href], button, input:not([type="hidden"]), select, textarea, summary, [tabindex]';
const FIELD = 'input:not([type="hidden"]), textarea, select';

/** Open dialogs, the newest (top) one last. */
const stack: DialogDirective[] = [];
/** Recently focused or clicked controls, so focus can go back to the one that opened a dialog. */
const recent: HTMLElement[] = [];
/** Page areas held still while a dialog is open. */
const held = new Map<HTMLElement, { overflow: string; padding: string; count: number }>();
let nameCount = 0;

function remember(target: EventTarget | null): void {
    if (!(target instanceof HTMLElement) || target === document.body) return;
    recent.push(target);
    if (recent.length > 30) recent.shift();
}

if (typeof document !== 'undefined') {
    document.addEventListener('focusin', event => remember(event.target), true);
    // Safari does not focus a button that is clicked.
    document.addEventListener('click', event => remember((event.target as Element | null)?.closest?.('button, a[href], [tabindex]') ?? null), true);
}

function isShown(element: HTMLElement): boolean {
    return (element as HTMLElement & { checkVisibility?: () => boolean }).checkVisibility?.() ?? true;
}

function onKeydown(event: KeyboardEvent): void {
    const top = stack[stack.length - 1];
    // A list or picker inside the dialog that used the key has already claimed it.
    if (!top || event.defaultPrevented) return;
    // A dialog that handles its own keys (the health ID and update prompts) may be above this one.
    const other = (document.activeElement as HTMLElement | null)?.closest?.('[aria-modal="true"]');
    if (other && !stack.some(dialog => dialog.host === other)) return;
    if (event.key === 'Escape') {
        event.preventDefault();
        void top.requestClose();
    } else if (event.key === 'Tab') {
        top.keepFocus(event);
    }
}

/**
 * One behaviour for every dialog: it is announced by its heading, takes the focus, keeps Tab
 * inside, holds the page behind still and gives the focus back when it closes. Put it on the
 * outermost element of the dialog.
 *
 * Escape, and any control that calls `requestClose()`, emit `appDialogClose`, after asking
 * first when something was typed. Leave the output unbound for a dialog that needs a choice.
 * `data-dialog-initial` marks the control to focus instead of the first field, and
 * `data-tab-late` controls (unit switches) come after the last field.
 */
@Directive({ selector: '[appDialog]', standalone: true, exportAs: 'appDialog' })
export class DialogDirective implements OnInit, AfterViewInit, OnDestroy {
    @Input() confirmDiscard = true;
    @Output() appDialogClose = new EventEmitter<void>();

    readonly host: HTMLElement = inject(ElementRef).nativeElement;
    private readonly dialogs = inject(DialogService, { optional: true });
    private readonly i18n = inject(I18nService, { optional: true });

    private openers: HTMLElement[] = [];
    private readonly typed = new Map<Field, string>();
    private holding: HTMLElement[] = [];
    private asking = false;

    ngOnInit(): void {
        const active = document.activeElement as HTMLElement | null;
        this.openers = [...(active && active !== document.body ? [active] : []), ...[...recent].reverse()];
        if (!this.host.hasAttribute('role')) this.host.setAttribute('role', 'dialog');
        this.host.setAttribute('aria-modal', 'true');
        if (!this.host.hasAttribute('tabindex')) this.host.setAttribute('tabindex', '-1');
        this.host.addEventListener('focusin', this.noteField);
        this.host.addEventListener('wheel', this.holdPage, { passive: false });
        this.host.addEventListener('touchmove', this.holdPage, { passive: false });
        if (stack.length === 0) document.addEventListener('keydown', onKeydown);
        stack.push(this);
    }

    ngAfterViewInit(): void {
        setTimeout(() => {
            if (!stack.includes(this)) return;
            this.name();
            this.lockBackground();
            // A dialog may have chosen its own starting point already.
            if (this.host.contains(document.activeElement) && document.activeElement !== this.host) return;
            const controls = this.controls();
            const start = controls.find(control => control.hasAttribute('data-dialog-initial'))
                ?? controls.find(control => control.matches(FIELD))
                ?? controls[0]
                ?? this.host;
            start.focus();
        });
    }

    ngOnDestroy(): void {
        const at = stack.indexOf(this);
        if (at >= 0) stack.splice(at, 1);
        if (stack.length === 0) document.removeEventListener('keydown', onKeydown);
        for (const element of this.holding) {
            const lock = held.get(element);
            if (lock && --lock.count === 0) {
                element.style.overflow = lock.overflow;
                element.style.paddingRight = lock.padding;
                held.delete(element);
            }
        }
        this.holding = [];
        setTimeout(() => {
            const active = document.activeElement;
            // Something else took the focus, such as the next dialog.
            if (active && active !== document.body && active.isConnected && !this.host.contains(active)) return;
            this.openers.find(element => element.isConnected && !this.host.contains(element)
                && !(element as HTMLButtonElement).disabled && isShown(element))?.focus();
        });
    }

    /** True when a field holds something other than it did when the user reached it. */
    hasTypedText(): boolean {
        return [...this.typed].some(([field, before]) => this.valueOf(field) !== before);
    }

    async requestClose(): Promise<void> {
        if (this.asking) return;
        if (this.confirmDiscard && this.dialogs && this.hasTypedText()) {
            this.asking = true;
            const discard = await this.dialogs.open({
                title: this.text('Discard what you typed?'),
                message: this.text('What you typed here has not been saved.'),
                type: 'confirm',
                confirmText: this.text('Discard'),
                cancelText: this.text('Keep editing')
            });
            this.asking = false;
            if (!discard) return;
        }
        this.appDialogClose.emit();
    }

    keepFocus(event: KeyboardEvent): void {
        const controls = this.controls();
        const active = document.activeElement as HTMLElement | null;
        const at = active ? controls.indexOf(active) : -1;
        const reordered = controls.some(control => control.hasAttribute('data-tab-late'));
        const last = controls.length - 1;
        // Inside the dialog the browser's own order does; only the ends and reordered forms need help.
        if (!reordered && at >= 0 && !(event.shiftKey ? at === 0 : at === last)) return;
        event.preventDefault();
        if (controls.length === 0) {
            this.host.focus();
            return;
        }
        const next = event.shiftKey
            ? (at <= 0 ? last : at - 1)
            : (at < 0 || at === last ? 0 : at + 1);
        controls[next].focus();
    }

    /** What Tab can reach, in the order it goes. */
    private controls(): HTMLElement[] {
        const all = Array.from(this.host.querySelectorAll<HTMLElement>(FOCUSABLE))
            .filter(element => !(element as HTMLButtonElement).disabled
                && element.getAttribute('tabindex') !== '-1' && isShown(element));
        const late = all.filter(element => element.hasAttribute('data-tab-late'));
        if (late.length === 0) return all;
        const rest = all.filter(element => !element.hasAttribute('data-tab-late'));
        const afterFields = rest.reduce((end, element, index) => element.matches(FIELD) ? index + 1 : end, 0);
        return [...rest.slice(0, afterFields), ...late, ...rest.slice(afterFields)];
    }

    private name(): void {
        if (this.host.hasAttribute('aria-label') || this.host.hasAttribute('aria-labelledby')) return;
        const heading = this.host.querySelector('h1, h2, h3');
        if (!heading) return;
        heading.id ||= `dialog-title-${++nameCount}`;
        this.host.setAttribute('aria-labelledby', heading.id);
    }

    /** Holds the scrolling areas around the dialog, keeping the width a scrollbar took. */
    private lockBackground(): void {
        for (let element = this.host.parentElement; element && element !== document.body; element = element.parentElement) {
            const lock = held.get(element);
            if (!lock && !(/auto|scroll/.test(getComputedStyle(element).overflowY) && element.scrollHeight > element.clientHeight)) continue;
            if (lock) {
                lock.count++;
            } else {
                held.set(element, { overflow: element.style.overflow, padding: element.style.paddingRight, count: 1 });
                const scrollbar = element.offsetWidth - element.clientWidth;
                if (scrollbar > 0) element.style.paddingRight = `${parseFloat(getComputedStyle(element).paddingRight) + scrollbar}px`;
                element.style.overflow = 'hidden';
            }
            this.holding.push(element);
        }
    }

    private readonly noteField = (event: Event): void => {
        const field = event.target as Field;
        if (field.matches?.(FIELD) && !this.typed.has(field)) this.typed.set(field, this.valueOf(field));
    };

    /** A wheel or swipe over the backdrop, or over a part that cannot scroll, goes nowhere. */
    private readonly holdPage = (event: Event): void => {
        for (let element = event.target as HTMLElement | null; element; element = element.parentElement) {
            const style = getComputedStyle(element);
            if ((/auto|scroll/.test(style.overflowY) && element.scrollHeight > element.clientHeight)
                || (/auto|scroll/.test(style.overflowX) && element.scrollWidth > element.clientWidth)) {
                element.style.overscrollBehavior = 'contain';
                return;
            }
            if (element === this.host) break;
        }
        event.preventDefault();
    };

    private valueOf(field: Field): string {
        return field instanceof HTMLInputElement && (field.type === 'checkbox' || field.type === 'radio')
            ? String(field.checked) : field.value;
    }

    private text(value: string): string {
        return this.i18n?.t(value) ?? value;
    }
}
