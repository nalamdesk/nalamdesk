import { Component, NgZone, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { DataService } from '../services/api.service';
import { DialogService } from '../shared/services/dialog.service';
import { LegalLinksComponent } from '../shared/components/legal-links.component';
import { isSealedRecords } from '../services/sealed-mode';

export interface CloudBackupView {
  available: boolean;
  enabled: boolean;
  status: 'pending' | 'active' | 'revoked' | null;
  needs: 'recovery-code' | 'reconnect' | 'replaced' | null;
  clinicName: string | null;
  phone: string | null;
  lastUploadAt: string | null;
  lastError: string | null;
}

const NEEDS: Record<NonNullable<CloudBackupView['needs']>, string> = {
  'recovery-code': 'Uploads are paused because the recovery code changed. Enter the new code to resume.',
  reconnect: 'Uploads are paused because this computer cannot use its old upload key. Enter the recovery code to reconnect.',
  replaced: 'Another computer now backs up to this clinic\'s folder. Enter the recovery code to back up from this one instead.'
};

/**
 * Private backup to NalamDesk Cloud: off until an admin turns it on with the
 * recovery code. Shown only where the build has a backup service.
 */
@Component({
  selector: 'app-cloud-backup',
  standalone: true,
  imports: [CommonModule, FormsModule, LegalLinksComponent],
  template: `
    <div *ngIf="sealed || view?.available" class="bg-white p-4 md:p-6 rounded-lg shadow-sm border border-gray-200 mb-6" data-testid="cloud-backup">
      <h3 class="text-lg font-medium text-gray-800 mb-2">Private Cloud Backup</h3>
      <p *ngIf="sealed" class="text-sm text-gray-600" data-testid="cloud-backup-unavailable">Cloud backup is not available with sealed records yet.</p>
      <ng-container *ngIf="!sealed">
      <p class="text-sm text-gray-500 mb-4">
        Each daily backup is also uploaded to NalamDesk Cloud, encrypted on this computer first. Only your recovery code
        opens it, and NalamDesk does not have the code. If you lose the code, nobody can recover the backup.
      </p>

      <p *ngIf="error" class="text-sm text-red-600 mb-3" role="alert">{{ error }}</p>

      <ng-container *ngIf="view as v">
        <div *ngIf="v.enabled" class="rounded-lg border p-3 mb-3 text-sm" data-testid="cloud-backup-state"
             [ngClass]="healthy ? 'border-green-200 bg-green-50 text-green-900' : 'border-amber-200 bg-amber-50 text-amber-900'">
          <p class="font-medium">{{ headline }}</p>
          <p class="text-xs mt-1">Last upload: {{ v.lastUploadAt ? (v.lastUploadAt | date:'medium') : 'none yet' }}</p>
          <p *ngIf="v.lastError && !v.needs" class="text-xs mt-1">Last problem: {{ v.lastError }}</p>
        </div>

        <!-- So the first copy, or a retry, need not wait for the daily time. -->
        <button *ngIf="canUpload" type="button" class="btn btn-outline btn-sm mr-2" [disabled]="busy" (click)="backUpNow()"
                data-testid="cloud-backup-now">
          {{ uploading ? 'Uploading…' : 'Back up to cloud now' }}
        </button>

        <form *ngIf="showForm" (ngSubmit)="enable()" class="space-y-3">
          <div *ngIf="!v.enabled" class="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div>
              <label for="cloud-backup-clinic" class="block text-xs font-bold text-gray-500 uppercase mb-1">Clinic name</label>
              <input id="cloud-backup-clinic" name="clinicName" [(ngModel)]="clinicName" maxlength="120"
                     class="input input-bordered input-sm w-full">
            </div>
            <div>
              <label for="cloud-backup-phone" class="block text-xs font-bold text-gray-500 uppercase mb-1">Phone number</label>
              <input id="cloud-backup-phone" name="phone" [(ngModel)]="phone" maxlength="20" inputmode="tel"
                     class="input input-bordered input-sm w-full">
            </div>
            <p class="text-xs text-gray-500 md:col-span-2">NalamDesk keeps the clinic name and phone number so it can confirm who is signing up.</p>
          </div>
          <div>
            <label for="cloud-backup-code" class="block text-xs font-bold text-gray-500 uppercase mb-1">Recovery code</label>
            <input id="cloud-backup-code" name="recoveryCode" type="password" [(ngModel)]="recoveryCode" autocomplete="off"
                   class="input input-bordered input-sm w-full font-mono" placeholder="The code you saved when the clinic was set up">
          </div>
          <div *ngIf="!v.enabled" class="text-xs text-gray-600">
            <label class="flex items-start gap-2 cursor-pointer">
              <input type="checkbox" name="acceptedTerms" class="mt-0.5" [(ngModel)]="acceptedTerms" data-testid="cloud-backup-terms">
              <span>I accept the Terms of Use for private backup. It is provided "as is", with no guarantee that a copy can be restored.</span>
            </label>
            <p class="mt-1 link-primary"><app-legal-links></app-legal-links></p>
          </div>
          <button type="submit" class="btn btn-primary btn-sm"
                  [disabled]="busy || !recoveryCode || !clinicName || !phone || (!v.enabled && !acceptedTerms)">
            {{ busy ? 'Checking…' : v.enabled ? 'Resume cloud backup' : 'Turn on cloud backup' }}
          </button>
        </form>

        <button *ngIf="v.enabled" type="button" class="btn btn-ghost btn-xs text-gray-500 mt-3" [disabled]="busy" (click)="disable()">
          Turn off
        </button>
      </ng-container>
      </ng-container>
    </div>
  `
})
export class CloudBackupComponent implements OnInit {
  readonly sealed = isSealedRecords();
  view: CloudBackupView | null = null;
  clinicName = '';
  phone = '';
  recoveryCode = '';
  acceptedTerms = false;
  error = '';
  busy = false;
  uploading = false;

  constructor(private readonly data: DataService, private readonly ngZone: NgZone, private readonly dialog: DialogService) { }

  private get bridge(): any {
    return (window as any).electron?.cloudBackup;
  }

  async ngOnInit(): Promise<void> {
    if (this.sealed) return;
    try {
      this.show(await this.call<CloudBackupView>('status', 'cloudBackupStatus'));
    } catch {
      // A LAN browser on the desktop app, or a server without it: nothing to show.
    }
  }

  get healthy(): boolean {
    const v = this.view;
    return !!v && v.status === 'active' && !v.needs && !v.lastError;
  }

  get headline(): string {
    const v = this.view!;
    if (v.status === 'revoked') return 'NalamDesk turned cloud backup off for this clinic. Contact support.';
    if (v.needs) return NEEDS[v.needs];
    if (v.status === 'pending') return 'Waiting for NalamDesk to confirm your clinic. Uploads start after that.';
    return 'Cloud backup is on.';
  }

  get showForm(): boolean {
    const v = this.view;
    return !!v && (!v.enabled || (!!v.needs && v.status !== 'revoked'));
  }

  get canUpload(): boolean {
    const v = this.view;
    return !!v && v.enabled && v.status === 'active' && !v.needs;
  }

  /** One backup now, on this computer and to the cloud. A failed upload shows as the last problem. */
  async backUpNow(): Promise<void> {
    if (this.sealed) return;
    this.ngZone.run(() => { this.uploading = true; });
    await this.act(async () => {
      const local = (window as any).electron?.backup;
      if (local) await local.runNow();
      else await this.data.invoke('backupRunNow');
      this.show(await this.call<CloudBackupView>('status', 'cloudBackupStatus'));
    });
    this.ngZone.run(() => { this.uploading = false; });
  }

  async enable(): Promise<void> {
    if (this.sealed) return;
    await this.act(async () => {
      this.show(await this.call<CloudBackupView>('enable', 'cloudBackupEnable',
        { recoveryCode: this.recoveryCode, clinicName: this.clinicName, phone: this.phone }));
      this.recoveryCode = '';
    });
  }

  async disable(): Promise<void> {
    if (this.sealed) return;
    const confirmed = await this.dialog.open({
      title: 'Turn off cloud backup?',
      message: 'This computer stops uploading. Copies already stored can still be restored with your recovery code.',
      type: 'confirm',
      confirmText: 'Turn off',
      cancelText: 'Cancel'
    });
    if (!confirmed) return;
    await this.act(async () => this.show(await this.call<CloudBackupView>('disable', 'cloudBackupDisable')));
  }

  private async act(work: () => Promise<void>): Promise<void> {
    this.busy = true;
    this.error = '';
    try {
      await work();
    } catch (error) {
      this.ngZone.run(() => { this.error = error instanceof Error ? error.message : 'Cloud backup failed.'; });
    } finally {
      this.ngZone.run(() => { this.busy = false; });
    }
  }

  private show(view: CloudBackupView): void {
    this.ngZone.run(() => {
      this.view = view;
      this.clinicName = view.clinicName ?? this.clinicName;
      this.phone = view.phone ?? this.phone;
    });
  }

  /** IPC in the desktop app, otherwise the server method. */
  private async call<T>(name: string, serverMethod: string, ...args: unknown[]): Promise<T> {
    if (!this.bridge) return this.data.invoke<T>(serverMethod, ...args);
    const result = await this.bridge[name](...args);
    if (!result?.ok) throw new Error(result?.error || 'Cloud backup failed.');
    return result.value as T;
  }
}
