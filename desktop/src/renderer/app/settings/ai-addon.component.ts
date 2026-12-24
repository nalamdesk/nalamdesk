import { Component, OnDestroy, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { LegalLinksComponent } from '../shared/components/legal-links.component';
import { DialogService } from '../shared/services/dialog.service';
import type { AiAddonStatus } from '../../../main/ai/AiAddon';

/** The AI add-on: download it, watch the download, or remove it. For admins, in the desktop app. */
@Component({
  selector: 'app-ai-addon',
  standalone: true,
  imports: [CommonModule, FormsModule, LegalLinksComponent],
  template: `
    <div *ngIf="status?.supported" class="bg-white p-4 md:p-6 rounded-lg shadow-sm border border-gray-200 mb-6" data-testid="settings-ai">
      <h3 class="text-lg font-medium text-gray-800 mb-1">AI features (optional add-on)</h3>
      <p class="text-sm text-gray-500">
        Adds a "Summarise" button to the consultation screen that shortens the notes of a patient's earlier visits.
        It runs on this computer only: no patient information is sent anywhere. It is slower on older computers,
        uses about 700 MB of memory while working, and can leave details out.
      </p>
      <p class="text-xs text-gray-500 mt-1">{{ status!.modelName }} (Apache 2.0) run by llama.cpp (MIT).</p>

      <div *ngIf="status!.downloading as progress" class="mt-4" data-testid="ai-progress">
        <progress class="progress progress-primary w-full max-w-md" [value]="progress.received" [max]="progress.total" aria-label="Download progress"></progress>
        <p class="text-sm text-gray-600">{{ megabytes(progress.received) }} of {{ megabytes(progress.total) }} MB</p>
        <button type="button" class="btn btn-ghost btn-sm mt-1" (click)="cancel()">Cancel</button>
      </div>

      <div *ngIf="!status!.downloading && !status!.installed" class="mt-4 text-xs text-gray-600">
        <label class="flex items-start gap-2 cursor-pointer">
          <input type="checkbox" class="mt-0.5" [(ngModel)]="acceptedTerms" data-testid="ai-terms">
          <span>I understand that AI summaries can be wrong or incomplete, are not medical advice, and must be checked against the patient's record. I accept the Terms of Use.</span>
        </label>
        <p class="mt-1 link-primary"><app-legal-links></app-legal-links></p>
      </div>

      <div *ngIf="!status!.downloading" class="mt-4 flex flex-wrap items-center gap-3">
        <button type="button" *ngIf="!status!.installed" class="btn btn-primary btn-sm" [disabled]="busy || !acceptedTerms" (click)="install()" data-testid="ai-install">
          Download ({{ megabytes(status!.downloadBytes) }} MB)
        </button>
        <ng-container *ngIf="status!.installed">
          <span class="text-sm text-green-700" data-testid="ai-installed">Installed on this computer.</span>
          <button type="button" class="btn btn-outline btn-sm" [disabled]="busy" (click)="remove()" data-testid="ai-remove">Remove</button>
        </ng-container>
      </div>
      <p *ngIf="error || status!.error" class="text-sm text-red-600 mt-2" role="alert" data-testid="ai-error">{{ error || status!.error }}</p>
    </div>
  `
})
export class AiAddonComponent implements OnInit, OnDestroy {
  status: AiAddonStatus | null = null;
  busy = false;
  acceptedTerms = false;
  error = '';
  private poll: ReturnType<typeof setTimeout> | null = null;
  private destroyed = false;

  constructor(private dialog: DialogService) { }

  ngOnInit(): void {
    void this.run((ai) => ai.status());
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    if (this.poll) clearTimeout(this.poll);
  }

  megabytes(bytes: number): number {
    return Math.round(bytes / 1e6);
  }

  install(): Promise<void> {
    return this.run((ai) => ai.install());
  }

  cancel(): Promise<void> {
    return this.run((ai) => ai.cancel());
  }

  async remove(): Promise<void> {
    const confirmed = await this.dialog.open({
      title: 'Remove the AI add-on?',
      message: 'Summaries stop working on this computer until you download it again. Patient records are not affected.',
      type: 'confirm',
      confirmText: 'Remove',
      cancelText: 'Keep'
    });
    if (confirmed) await this.run((ai) => ai.remove());
  }

  private async run(call: (ai: NonNullable<Window['electron']['ai']>) => Promise<AiAddonStatus>): Promise<void> {
    const ai = window.electron?.ai;
    if (!ai) return;
    this.busy = true;
    this.error = '';
    try {
      this.status = await call(ai);
    } catch (e) {
      console.error('AI add-on request failed', e);
      this.error = 'That did not work. Please try again.';
    } finally {
      this.busy = false;
    }
    this.watch();
  }

  /** Follows a running download, including one started before this page opened. */
  private watch(): void {
    if (this.poll) clearTimeout(this.poll);
    this.poll = null;
    if (!this.destroyed && this.status?.downloading) {
      this.poll = setTimeout(() => void this.run((ai) => ai.status()), 1000);
    }
  }
}
