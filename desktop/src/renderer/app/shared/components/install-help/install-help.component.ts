import { AfterViewInit, Component, ElementRef, EventEmitter, HostListener, Output, ViewChild } from '@angular/core';
import { CommonModule } from '@angular/common';
import { TranslatePipe } from '../../../i18n/t.pipe';
import { InstallService } from '../../services/install.service';

/** Steps for adding NalamDesk to a phone's home screen. */
@Component({
  selector: 'app-install-help',
  standalone: true,
  imports: [CommonModule, TranslatePipe],
  template: `
    <div class="fixed inset-0 z-[100] flex items-center justify-center p-4"
         role="dialog" aria-modal="true" aria-labelledby="install-title" data-testid="install-help">
      <div class="fixed inset-0 bg-black/50" (click)="closed.emit()"></div>
      <div class="relative bg-white rounded-lg border border-gray-200 shadow-lg w-full max-w-sm max-h-[90dvh] flex flex-col">
        <h2 id="install-title" class="text-lg font-bold text-gray-800 px-5 pt-5">{{ 'Install on this phone' | t }}</h2>

        <div class="px-5 py-3 overflow-y-auto text-sm text-gray-700 space-y-4">
          <button *ngIf="install.prompt()" type="button" (click)="installNow()"
                  class="w-full px-4 py-2 rounded-md bg-blue-600 text-white font-medium hover:bg-blue-700 transition-colors">
            {{ 'Install' | t }}
          </button>

          <section *ngIf="platform !== 'ios'" data-testid="install-android">
            <h3 class="font-semibold text-gray-800 mb-1">{{ 'Android (Chrome)' | t }}</h3>
            <ol class="list-decimal pl-5 space-y-1">
              <li>{{ 'Open the browser menu (three dots).' | t }}</li>
              <li>{{ 'Tap "Add to Home screen" or "Install app".' | t }}</li>
              <li>{{ 'If there is no install choice, ask your admin about a trusted certificate for the clinic server.' | t }}</li>
            </ol>
          </section>

          <section *ngIf="platform !== 'android'" data-testid="install-ios">
            <h3 class="font-semibold text-gray-800 mb-1">{{ 'iPhone (Safari)' | t }}</h3>
            <ol class="list-decimal pl-5 space-y-1">
              <li>{{ 'Tap the Share button.' | t }}</li>
              <li>{{ 'Tap "Add to Home Screen", then "Add".' | t }}</li>
              <li>{{ 'The installed app keeps its own storage. If it asks for a join code, get a new one from an admin and join inside the installed app.' | t }}</li>
            </ol>
          </section>

          <p class="text-gray-600">{{ 'You still need the clinic server and your sign-in. Closing the app can sign you out.' | t }}</p>
        </div>

        <div class="px-5 pb-5 pt-2 flex justify-end">
          <button #closeButton type="button" (click)="closed.emit()"
                  class="px-4 py-2 text-gray-600 hover:bg-gray-100 rounded-md border border-gray-200 bg-white transition-colors">
            {{ 'Close' | t }}
          </button>
        </div>
      </div>
    </div>
  `
})
export class InstallHelpComponent implements AfterViewInit {
  @Output() closed = new EventEmitter<void>();
  @ViewChild('closeButton') private closeButton?: ElementRef<HTMLButtonElement>;

  readonly platform;

  constructor(public readonly install: InstallService) {
    this.platform = install.platform();
  }

  ngAfterViewInit(): void {
    this.closeButton?.nativeElement.focus();
  }

  @HostListener('document:keydown.escape')
  onEscape(): void {
    this.closed.emit();
  }

  async installNow(): Promise<void> {
    await this.install.install();
    this.closed.emit();
  }
}
