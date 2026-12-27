import { ChangeDetectionStrategy, Component, OnInit, signal } from '@angular/core';
import { sealedSettings } from '../../services/sealed-mode';

/** With sealed records only: that they are sealed, and the Organisation ID to copy. */
@Component({
  selector: 'app-sealed-identity',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="flex flex-wrap items-center gap-2" data-testid="sealed-identity">
      <span class="inline-flex items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-3 py-1 text-xs font-bold text-emerald-800"
            title="Only your own devices can open your records. NalamDesk cannot.">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>
        End-to-end encrypted
      </span>
      @if (organisation(); as id) {
        <span class="inline-flex items-center gap-2 rounded-full border border-blue-100 bg-blue-50 py-0.5 pl-3 pr-1">
          <span class="text-xs text-gray-600">Organisation ID</span>
          <strong class="font-mono text-xs text-blue-800" data-testid="organisation-id">{{ id }}</strong>
          <button type="button" class="btn btn-circle btn-ghost btn-xs text-blue-700" (click)="copy(id)"
                  [attr.aria-label]="copied() ? 'Organisation ID copied' : 'Copy Organisation ID'" title="Copy Organisation ID">
            @if (copied()) {
              <span aria-hidden="true">✓</span>
            } @else {
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
            }
          </button>
        </span>
      }
    </div>
  `
})
export class SealedIdentityComponent implements OnInit {
  readonly organisation = signal('');
  readonly copied = signal(false);

  async ngOnInit(): Promise<void> {
    try {
      this.organisation.set(await sealedSettings()?.organisation() ?? '');
    } catch {
      // Shown next time: the service gives it once it can be reached.
    }
  }

  async copy(id: string): Promise<void> {
    await navigator.clipboard.writeText(id);
    this.copied.set(true);
    setTimeout(() => this.copied.set(false), 2000);
  }
}
