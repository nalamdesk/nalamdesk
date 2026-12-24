import { Component } from '@angular/core';
import { PRIVACY_URL, TERMS_URL } from '../../../../shared/terms';
import { TranslatePipe } from '../../i18n/t.pipe';

/** Links to the published terms and privacy policy; the desktop app opens them in the browser. */
@Component({
  selector: 'app-legal-links',
  standalone: true,
  imports: [TranslatePipe],
  template: `
    <a class="underline" [href]="termsUrl" target="_blank" rel="noopener" (click)="open($event, termsUrl)">{{ 'Terms of Use' | t }}</a>
    ·
    <a class="underline" [href]="privacyUrl" target="_blank" rel="noopener" (click)="open($event, privacyUrl)">{{ 'Privacy Policy' | t }}</a>
  `
})
export class LegalLinksComponent {
  readonly termsUrl = TERMS_URL;
  readonly privacyUrl = PRIVACY_URL;

  open(event: Event, url: string): void {
    const utils = (globalThis as any).electron?.utils;
    if (!utils?.openExternal) return;
    event.preventDefault();
    void utils.openExternal(url);
  }
}
