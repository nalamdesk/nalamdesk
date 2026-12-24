import { Component, OnInit } from '@angular/core';
import { CommonModule, DatePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { DataService } from '../services/api.service';
import { DialogService } from '../shared/services/dialog.service';
import { ToastService } from '../shared/services/toast.service';
import { isSealedRecords } from '../services/sealed-mode';
import type { ServerInstall, ServerVersionStatus, VersionResult } from '../../../shared/server-version';

const GUIDE_URL = 'https://github.com/nalamdesk/nalamdesk/blob/master/docs/self-hosting.md#upgrades';

const STEPS: Record<ServerInstall, string> = {
  docker: 'On the computer that runs the server: docker compose pull && docker compose up -d',
  deb: 'On the server: download the new .deb, then sudo apt install ./nalamdesk-server_<new>_amd64.deb',
  windows: 'On the server: extract the new zip and run its install-service.ps1'
};

/** A Date as `<input type="datetime-local">` writes it, in this computer's time. */
export function localInputValue(date: Date): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}T${two(date.getHours())}:${two(date.getMinutes())}`;
}

/**
 * The Server version card: what the NalamDesk Server runs and what it can
 * move to. A hosted clinic's admin picks when; a self-hosted one is shown the
 * steps for their install. For admins, in the browser and the joined app.
 */
@Component({
  selector: 'app-server-version',
  standalone: true,
  imports: [CommonModule, FormsModule, DatePipe],
  template: `
    <div class="bg-white p-4 md:p-6 rounded-lg shadow-sm border border-gray-200 mb-6" data-testid="server-version">
      <h3 class="text-lg font-medium text-gray-800 mb-1">Server version</h3>

      <p *ngIf="sealed" class="text-sm text-gray-600" data-testid="server-version-unavailable">Server version and updates are not available with sealed records yet.</p>
      <p *ngIf="!sealed && !status && !error" class="text-sm text-gray-500">Checking…</p>
      <div *ngIf="!sealed && error" class="alert alert-error text-sm my-2" data-testid="server-version-error">{{ error }}</div>

      <ng-container *ngIf="!sealed">
      <ng-container *ngIf="status">
        <p class="text-sm text-gray-500">Running version <span class="font-mono">{{ status.current }}</span></p>

        <p *ngIf="status.last" class="text-sm mt-2" data-testid="server-version-last"
           [class.text-red-600]="status.last.outcome !== 'changed'" [class.text-gray-500]="status.last.outcome === 'changed'">
          {{ lastText(status.last) }} ({{ status.last.at | date:'medium' }})
        </p>

        <div *ngIf="status.available as next" class="mt-4 border-t pt-4" data-testid="server-version-available">
          <div class="flex items-center gap-2">
            <span class="font-medium text-gray-800">Version {{ next.version }} is available</span>
            <span *ngIf="next.security" class="badge badge-error badge-sm">Security fix</span>
          </div>
          <p *ngIf="next.notes" class="text-sm text-gray-600 mt-1 whitespace-pre-line">{{ next.notes }}</p>
          <a *ngIf="next.notesUrl" class="link link-primary text-sm" [href]="next.notesUrl" target="_blank" rel="noopener">What is new</a>
          <p *ngIf="next.deadline" class="text-sm text-gray-600 mt-2" data-testid="server-version-deadline">
            It is installed by itself after {{ next.deadline | date:'medium' }}, at night, if you have not chosen a time before then.
          </p>
        </div>
        <p *ngIf="!status.available && (status.hosting === 'hosted' || status.checkEnabled)" class="text-sm text-gray-500 mt-2" data-testid="server-version-current">
          No newer version is {{ status.hosting === 'hosted' ? 'offered to your clinic' : 'known' }}.
        </p>

        <!-- Hosted: we run the server; the admin picks when. -->
        <ng-container *ngIf="status.hosting === 'hosted'">
          <div *ngIf="status.scheduled as scheduled" class="mt-4 text-sm flex items-center justify-between gap-3 rounded-lg border border-blue-200 bg-blue-50 text-blue-900 p-3" data-testid="server-version-scheduled">
            <span>Upgrade to {{ scheduled.version }} set for {{ scheduled.at | date:'medium' }}. It starts within a minute of that time.</span>
            <button type="button" class="btn btn-ghost btn-xs" [disabled]="busy" (click)="cancel()">Cancel</button>
          </div>
          <div *ngIf="status.available && !status.scheduled" class="mt-4 flex flex-wrap items-end gap-3">
            <button type="button" class="btn btn-primary btn-sm" [disabled]="busy" (click)="upgradeNow()" data-testid="upgrade-now">Upgrade now</button>
            <div>
              <label for="upgrade-at" class="block text-xs font-semibold text-gray-600 mb-1">Or choose a day and time</label>
              <input id="upgrade-at" type="datetime-local" class="input input-bordered input-sm" [(ngModel)]="at" [min]="min" [max]="max">
            </div>
            <button type="button" class="btn btn-outline btn-sm" [disabled]="busy || !at" (click)="schedule()" data-testid="schedule-upgrade">Schedule</button>
          </div>
          <p class="text-xs text-gray-500 mt-4">
            The clinic is unavailable for a few minutes during an upgrade. A version that does not start is undone by itself.
            To go back later, ask us: the earlier version is kept for 7 days.
          </p>
        </ng-container>

        <!-- Self-hosted: whoever runs the server upgrades it. -->
        <ng-container *ngIf="status.hosting === 'self'">
          <div *ngIf="status.available" class="mt-4" data-testid="server-version-steps">
            <button type="button" class="btn btn-outline btn-sm" [disabled]="busy" (click)="backUpNow()" data-testid="back-up-first">1. Back up now</button>
            <p class="text-sm text-gray-700 mt-3">2. {{ steps }}</p>
            <a class="link link-primary text-sm" [href]="guideUrl" target="_blank" rel="noopener">Full upgrade guide</a>
            <p class="text-xs text-gray-500 mt-2">To go back, install the earlier version and restore that backup.</p>
          </div>
          <label class="flex items-center gap-2 mt-4 text-sm text-gray-700">
            <input type="checkbox" class="checkbox checkbox-sm" data-testid="update-check"
                   [checked]="status.checkEnabled" [disabled]="busy || status.checkLocked" (change)="setCheck($event)">
            Ask nalamdesk.com once a day for a newer version. Nothing about your clinic is sent.
          </label>
          <p *ngIf="status.checkLocked" class="text-xs text-gray-500 mt-1">Turned off where the server is installed (NALAMDESK_UPDATE_CHECK).</p>
        </ng-container>
      </ng-container>
      </ng-container>
    </div>
  `
})
export class ServerVersionComponent implements OnInit {
  readonly sealed = isSealedRecords();
  status: ServerVersionStatus | null = null;
  error = '';
  busy = false;
  at = '';
  min = '';
  max = '';
  readonly guideUrl = GUIDE_URL;

  constructor(private data: DataService, private dialog: DialogService, private toast: ToastService) { }

  ngOnInit(): void {
    if (this.sealed) return;
    void this.run('serverVersionStatus', undefined, 'Could not read the server version.');
  }

  get steps(): string {
    return STEPS[this.status?.install ?? 'docker'];
  }

  lastText(last: VersionResult): string {
    if (last.outcome === 'changed') return `Changed to ${last.version}.`;
    if (last.outcome === 'returned') return `The upgrade to ${last.version} did not work. Your clinic and its data were put back as they were.`;
    return `The upgrade to ${last.version} could not be done. We have been told.`;
  }

  async upgradeNow(): Promise<void> {
    const next = this.status?.available;
    if (!next) return;
    const confirmed = await this.dialog.open({
      title: `Upgrade to ${next.version} now?`,
      message: 'Everyone is disconnected for a few minutes. Finish what is being entered first.',
      type: 'confirm',
      confirmText: 'Upgrade now',
      cancelText: 'Not now'
    });
    if (!confirmed) return;
    await this.run('serverUpgradeRequest', { version: next.version }, 'Could not ask for the upgrade.');
  }

  async schedule(): Promise<void> {
    const next = this.status?.available;
    const when = new Date(this.at);
    if (!next || Number.isNaN(when.getTime())) return;
    await this.run('serverUpgradeRequest', { version: next.version, at: when.toISOString() }, 'Could not schedule the upgrade.');
  }

  cancel(): Promise<void> {
    return this.run('serverUpgradeCancel', undefined, 'Could not cancel the upgrade.');
  }

  async setCheck(event: Event): Promise<void> {
    const box = event.target as HTMLInputElement;
    await this.run('serverUpdateCheckSet', { enabled: box.checked }, 'Could not change that setting.');
    box.checked = !!this.status?.checkEnabled;
  }

  async backUpNow(): Promise<void> {
    if (this.sealed) return;
    this.busy = true;
    try {
      await this.data.invoke('backupRunNow');
      this.toast.success('Local backup finished.', 'Backup Complete');
    } catch (e) {
      this.error = e instanceof Error && e.message ? e.message : 'The backup failed. Do not upgrade until one has worked.';
    } finally {
      this.busy = false;
    }
  }

  private async run(method: string, input: object | undefined, failure: string): Promise<void> {
    if (this.sealed) return;
    this.busy = true;
    this.error = '';
    try {
      this.status = await this.data.invoke<ServerVersionStatus>(method, ...(input ? [input] : []));
      this.min = localInputValue(new Date());
      const deadline = this.status.available?.deadline;
      this.max = deadline && Date.parse(deadline) > Date.now() ? localInputValue(new Date(deadline)) : '';
    } catch (e) {
      this.error = e instanceof Error && e.message ? e.message : failure;
    } finally {
      this.busy = false;
    }
  }
}
