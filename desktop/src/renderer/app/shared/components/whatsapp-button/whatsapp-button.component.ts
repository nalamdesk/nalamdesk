import { Component, Input, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { I18nService } from '../../../i18n/i18n.service';
import { TranslatePipe } from '../../../i18n/t.pipe';
import { openInBrowser } from '../../services/external-link';
import { DialogService } from '../../services/dialog.service';
import { appointmentMessage, whatsappLink, whatsappNumber } from '../../services/whatsapp';
import { isSealedRecords } from '../../../services/sealed-mode';

/**
 * "Send on WhatsApp" for one appointment. It only opens the chat: staff read
 * the message and press send in their own WhatsApp, and NalamDesk sends and
 * stores nothing. Hidden when the mobile number is unusable, and with sealed
 * records, whose window opens no outside links.
 */
@Component({
    selector: 'app-whatsapp-button',
    // No box of its own, so a row without a button keeps its spacing.
    host: { class: 'contents' },
    standalone: true,
    imports: [CommonModule, TranslatePipe],
    template: `
    <a *ngIf="link as href" [href]="href" target="_blank" rel="noopener noreferrer" (click)="open($event, href)"
       data-testid="whatsapp-send" [attr.aria-label]="compact ? ('Send on WhatsApp' | t) : null" [attr.title]="compact ? ('Send on WhatsApp' | t) : null"
       class="btn btn-sm btn-ghost flex-nowrap gap-1.5 whitespace-nowrap font-medium text-gray-700 max-md:h-11"
       [class.border]="!compact" [class.border-gray-300]="!compact">
      <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.4 8.4 0 0 1-12.6 7.3L3 20l1.3-5.2A8.4 8.4 0 1 1 21 11.5Z"/></svg>
      {{ (compact ? 'WhatsApp' : 'Send on WhatsApp') | t }}
    </a>
  `
})
export class WhatsappButtonComponent {
    @Input() phone: string | null | undefined;
    @Input() date = '';
    @Input() time: string | undefined;
    @Input() clinic = '';
    /** In a list row: the short label, without a border. */
    @Input() compact = false;

    private i18n = inject(I18nService);
    private dialog = inject(DialogService);
    private readonly sealed = isSealedRecords();

    get link(): string | null {
        const number = this.sealed ? null : whatsappNumber(this.phone);
        if (!number || !this.date) return null;
        return whatsappLink(number, appointmentMessage(this.i18n, { clinic: this.clinic, date: this.date, time: this.time }));
    }

    async open(event: Event, url: string): Promise<void> {
        if (await openInBrowser(event, url)) return;
        await this.dialog.open({
            title: this.i18n.t('Could not open WhatsApp'),
            message: this.i18n.t('Check that this computer has a web browser, then try again.'),
            type: 'error'
        });
    }
}
