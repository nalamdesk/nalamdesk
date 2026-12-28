import { Component, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import type { ClinicComputer, ClinicComputerStatus } from '../../../shared/sealed/connector';
import { CloudOfferService } from '../services/cloud-offer.service';
import { DialogService } from '../shared/services/dialog.service';

const bridge = () => (globalThis as { nalamdeskSealed?: { computer?: ClinicComputer } }).nalamdeskSealed?.computer;

/**
 * With sealed records, any open page does ABDM and online booking. A clinic
 * computer is for an organisation that wants them running when every page is
 * closed: an administrator chooses it here, in the NalamDesk app on that
 * computer, so a browser shows this only once one is chosen.
 */
@Component({
  selector: 'app-clinic-computer',
  standalone: true,
  imports: [CommonModule],
  template: `
  <div *ngIf="error || status?.here || status?.chosen" class="bg-white p-4 md:p-6 rounded-lg shadow-sm border border-gray-200 mt-6" data-testid="clinic-computer">
    <h3 class="text-lg font-medium text-gray-800">Clinic computer (optional)</h3>
    <p class="text-sm text-gray-500 mb-4">ABDM and online booking work while NalamDesk is open on any of your devices. To keep them going when every page is closed, choose a computer that stays on with the NalamDesk app running.</p>

    <p *ngIf="error" class="text-sm text-red-600 mb-3" role="alert">{{ error }}</p>

    <ng-container *ngIf="status as s">
      <p class="text-sm text-gray-700" data-testid="clinic-computer-chosen">
        <ng-container *ngIf="s.chosen; else none">
          <strong>{{ s.chosen.label }}</strong> is the clinic computer<span *ngIf="isThis">, which is this one</span>.
        </ng-container>
        <ng-template #none>No clinic computer is chosen yet.</ng-template>
      </p>
      <p *ngIf="warning" class="text-sm text-amber-700 mt-1" data-testid="clinic-computer-warning">{{ warning }}</p>

      <div class="flex flex-wrap gap-2 mt-3">
        <p *ngIf="s.here" class="basis-full text-sm text-gray-500">Closing the window leaves NalamDesk running in the tray.</p>
        <button *ngIf="s.here && !inUseHere" type="button" class="btn btn-primary btn-sm" [disabled]="busy" (click)="choose()">Use this computer</button>
        <button *ngIf="s.chosen" type="button" class="btn btn-outline btn-sm" [disabled]="busy" (click)="remove()">Stop using it</button>
      </div>
    </ng-container>
  </div>
  `
})
export class ClinicComputerComponent implements OnInit {
  status: ClinicComputerStatus | null = null;
  error = '';
  busy = false;

  constructor(private dialog: DialogService, private offer: CloudOfferService) { }

  ngOnInit() {
    return this.load();
  }

  get isThis(): boolean {
    const { chosen, here } = this.status ?? { chosen: null, here: null };
    return !!chosen && here?.device === chosen.device;
  }

  /** Chosen, and working: there is nothing to set up again. */
  get inUseHere(): boolean {
    return this.isThis && !this.status!.chosen!.removed && this.status!.here!.state !== 'failed';
  }

  get warning(): string {
    const { chosen, here } = this.status ?? { chosen: null, here: null };
    if (!chosen) return '';
    if (chosen.removed) return 'It was removed from the organisation. Choose another.';
    if (!this.isThis) return '';
    if (here!.state === 'failed') return here!.problem || 'This computer is not working as the clinic computer. Set it up again.';
    if (here!.state === 'offline') return 'It cannot reach the service at the moment.';
    return '';
  }

  private async load() {
    try {
      this.status = await bridge()!.status();
    } catch (error: any) {
      this.error = error?.message || 'Could not read the clinic computer.';
    }
  }

  private async act(work: () => Promise<void>) {
    this.busy = true;
    this.error = '';
    try {
      await work();
    } catch (error: any) {
      this.error = error?.message || 'That did not work.';
    } finally {
      await Promise.all([this.load(), this.offer.refresh()]);
      this.busy = false;
    }
  }

  choose() {
    return this.act(() => bridge()!.choose());
  }

  async remove() {
    const confirmed = await this.dialog.open({
      title: 'Stop using the clinic computer?',
      message: `${this.status!.chosen!.label} is removed from the organisation's devices. ABDM and online booking then work only while NalamDesk is open on a device. You may need to pair again.`,
      type: 'confirm',
      confirmText: 'Stop using it',
      cancelText: 'Cancel'
    });
    if (confirmed) await this.act(() => bridge()!.remove());
  }
}
