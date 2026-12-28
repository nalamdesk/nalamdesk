import { ChangeDetectionStrategy, ChangeDetectorRef, Component, OnDestroy, OnInit, ViewEncapsulation, inject } from '@angular/core';
import { DatePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import type { SealedDeviceRow, SealedDevicesView, WaitingDevice, WakingState } from '../../../shared/sealed/devices-screen';
import { recoverySheet, recoveryText } from '../../../shared/sealed/recovery-sheet';
import { sealedSettings } from '../services/sealed-mode';
import { DialogDirective } from '../shared/directives/dialog.directive';
import { DialogService } from '../shared/services/dialog.service';
import { ToastService } from '../shared/services/toast.service';

/** How often to look for a new device asking, while this page is open. */
const LOOK_EVERY = 3000;

const kindOf = (device: string) => device.split('-')[0];
const KINDS: Record<string, string> = { computer: 'Computer', tablet: 'Tablet', phone: 'Phone', connector: 'Clinic computer' };

/** Hands the browser a file to keep. */
function download(name: string, content: BlobPart, type: string) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([content], { type }));
  link.download = name;
  link.click();
  // The download reads the address after the click returns.
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
}

const today = () => new Date().toISOString().slice(0, 10);

/**
 * Settings, Devices, with sealed records: the devices that can open them,
 * letting a new one in, the recovery codes and the organisation's own copy.
 */
@Component({
  selector: 'app-sealed-devices',
  standalone: true,
  imports: [DatePipe, FormsModule, DialogDirective],
  changeDetection: ChangeDetectionStrategy.OnPush,
  // Printing shows the codes alone, which takes a rule about the whole page.
  encapsulation: ViewEncapsulation.None,
  styles: [`
    @media print {
      body:has(.recovery-codes) * { visibility: hidden; }
      body:has(.recovery-codes) .recovery-codes, body:has(.recovery-codes) .recovery-codes * { visibility: visible; }
      body:has(.recovery-codes) .recovery-codes { position: fixed; inset: 0 0 auto 0; }
    }
  `],
  template: `
    <div class="max-w-3xl space-y-6" data-testid="sealed-devices">
      <div>
        <h2 class="mb-1 text-xl font-bold text-gray-800">Devices</h2>
        <p class="text-sm text-gray-500">Only the devices listed here can open your records. One not opened for 30 working days is removed by itself.</p>
      </div>

      @if (error) {
        <div class="alert alert-error text-sm" role="alert">{{ error }}</div>
      }

      @for (one of waiting; track one.request) {
        <div class="flex flex-wrap items-center gap-3 rounded-lg border border-amber-300 bg-amber-50 p-4" data-testid="waiting-device">
          <p class="min-w-[12rem] flex-1 text-sm font-semibold text-amber-900">A {{ kindName(one.device).toLowerCase() }} is asking to join.</p>
          <button type="button" class="btn btn-primary btn-sm" (click)="look(one)">Check it</button>
        </div>
      }

      @if (view) {
        <ul class="divide-y divide-gray-200 rounded-lg border border-gray-200 bg-white px-4">
          @for (row of view.devices; track row.device) {
            <li class="flex flex-wrap items-center gap-3 py-3" data-testid="sealed-device">
              <div class="min-w-[10rem] flex-1">
                @if (renaming === row.device) {
                  <form class="flex flex-wrap items-center gap-2" (ngSubmit)="saveName(row)">
                    <input class="input input-bordered input-sm" name="deviceName" [(ngModel)]="newName" maxlength="40"
                           [attr.aria-label]="'Name for ' + title(row)">
                    <button type="submit" class="btn btn-primary btn-sm" [disabled]="busy || !newName.trim()">Save name</button>
                    <button type="button" class="btn btn-ghost btn-sm" (click)="renaming = ''">Cancel</button>
                  </form>
                } @else {
                  <div class="text-sm font-semibold text-gray-800">{{ title(row) }}</div>
                  <div class="text-xs text-gray-500">{{ kindName(row.device) }} · {{ row.device }}@if (row.lastUsed && !row.self) { · Last opened {{ row.lastUsed | date: 'd MMM y' }}}</div>
                }
              </div>
              @if (row.behind) {
                <span class="rounded bg-amber-50 px-2 py-1 text-xs font-semibold text-amber-800" data-testid="device-behind">Not up to date</span>
              }
              @if (renaming !== row.device) {
                <button type="button" class="btn btn-ghost btn-sm" (click)="rename(row)" [attr.aria-label]="'Rename ' + title(row)">Rename</button>
              }
              @if (row.self) {
                <span class="rounded bg-blue-50 px-2 py-1 text-xs font-semibold text-blue-700">This device</span>
              } @else {
                <button type="button" class="btn btn-ghost btn-sm text-red-700" [disabled]="busy" (click)="remove(row)"
                        [attr.aria-label]="'Remove ' + title(row)">Remove</button>
              }
            </li>
          }
        </ul>

        @if (anyBehind) {
          <p class="rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900" data-testid="behind-help">
            A device or recovery code was removed, and the devices marked “Not up to date” have not caught up.
            Open NalamDesk on them while online. Until the mark goes, don't rely on what they save.
            If one stays marked while in use, stop using it, remove it here and add it again.
          </p>
        }

        <section class="flex flex-wrap items-center gap-4 rounded-lg border border-gray-200 bg-white p-4 md:p-6">
          <div class="min-w-[14rem] flex-1">
            <h3 class="text-lg font-medium text-gray-800">Add a device</h3>
            <p class="text-sm text-gray-500">Send the sign-in link to the new device and sign in there. You will be asked here to allow it.</p>
          </div>
          <button type="button" class="btn btn-outline btn-sm" (click)="copyLink()">Copy sign-in link</button>
        </section>

        @if (waking) {
          <section class="flex flex-wrap items-center gap-4 rounded-lg border border-gray-200 bg-white p-4 md:p-6" data-testid="waking">
            <div class="min-w-[14rem] flex-1">
              <h3 class="text-lg font-medium text-gray-800">Answer ABDM when NalamDesk is closed</h3>
              <p class="text-sm text-gray-500">
                @switch (waking) {
                  @case ('on') { This device wakes for a moment to answer, and shows a quiet notification. Keep it on and online. }
                  @case ('blocked') { Notifications are blocked for NalamDesk. Allow them in this browser's site settings, then open this page again. }
                  @default { Patients and other hospitals can ask at any hour. Turn this on for one or two devices that stay on and online. }
                }
              </p>
            </div>
            @if (waking !== 'blocked') {
              <button type="button" class="btn btn-outline btn-sm" [disabled]="busy" (click)="switchWaking()">{{ waking === 'on' ? 'Turn off' : 'Turn on' }}</button>
            }
          </section>
        }

          <section class="rounded-lg border border-gray-200 bg-white p-4 md:p-6">
            <div class="flex flex-wrap items-center gap-4">
              <div class="min-w-[14rem] flex-1">
                <h3 class="text-lg font-medium text-gray-800">Recovery codes</h3>
                <p class="text-sm text-gray-500" data-testid="codes-left">
                  {{ view.recoveryCodes }} {{ view.recoveryCodes === 1 ? 'code works' : 'codes work' }}.
                  {{ view.root ? 'Lost the page, or someone saw it? Make new ones.' : 'Only the root user can make new ones.' }}
                </p>
              </div>
              @if (view.root) {
                <button type="button" class="btn btn-outline btn-sm" [disabled]="busy" (click)="newCodes()">Make new codes</button>
              }
            </div>

            @if (view.newCodes) {
              <div class="mt-4" data-testid="new-codes">
                <div class="recovery-codes">
                  <p class="font-bold text-gray-800">NalamDesk recovery codes</p>
                  <p class="mb-2 text-sm text-gray-600">Organisation ID {{ view.organisation }}. Each code works once. Keep this page away from your devices.</p>
                  <ol class="list-decimal space-y-1 pl-6 font-mono text-sm font-semibold text-gray-800">
                    @for (code of view.newCodes; track code) { <li>{{ code }}</li> }
                  </ol>
                </div>
                <div class="mt-3 flex flex-wrap gap-2">
                  <button type="button" class="btn btn-outline btn-sm" (click)="copyCodes()">Copy ID and codes</button>
                  <button type="button" class="btn btn-outline btn-sm" (click)="downloadCodes()">Download PDF</button>
                  <button type="button" class="btn btn-outline btn-sm" (click)="print()">Print</button>
                  <button type="button" class="btn btn-primary btn-sm" (click)="codesSaved()">I have saved them</button>
                </div>
              </div>
            }
          </section>

          <section class="rounded-lg border border-gray-200 bg-white p-4 md:p-6">
            <h3 class="text-lg font-medium text-gray-800">Your own copy</h3>
            <p class="mb-3 text-sm text-gray-500">Only you hold it: NalamDesk cannot make one for you.</p>
            <div class="flex flex-wrap gap-2">
              <button type="button" class="btn btn-outline btn-sm" [disabled]="busy" (click)="exportRecords()">Export the records</button>
              <button type="button" class="btn btn-outline btn-sm" [disabled]="busy" (click)="accessLog()">Download the access log</button>
            </div>
          </section>

        <details class="text-xs text-gray-500">
          <summary class="cursor-pointer">For support</summary>
          <p class="mt-2">Organisation number <span class="font-mono">{{ view.support.clinic }}</span></p>
          <p>Save <span data-testid="save-number">{{ view.support.save }}</span>, check code <span class="font-mono" data-testid="check-code">{{ view.support.check }}</span></p>
        </details>
      }
    </div>

    @if (checking) {
      <div appDialog #dlg="appDialog" (appDialogClose)="later()" class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
        <div class="w-full max-w-md space-y-4 rounded-lg bg-white p-6 shadow-xl" data-testid="allow-device">
          <h2 class="text-lg font-bold text-gray-800">Allow this {{ kindName(checking.device).toLowerCase() }}?</h2>
          @if (number) {
            <p class="text-sm text-gray-600">Allow it only if it shows this same number.</p>
            <p class="rounded-lg border border-gray-200 bg-gray-50 p-3 text-center font-mono text-2xl font-bold tracking-widest text-gray-900" data-testid="join-number">{{ number }}</p>
            <label class="block text-sm font-semibold text-gray-700">Name this device
              <input class="input input-bordered input-sm mt-1 w-full font-normal" name="allowName" [(ngModel)]="allowName" maxlength="40" placeholder="Reception phone">
            </label>
          } @else {
            <p class="text-sm text-gray-600" role="status">Waiting for the new device to answer…</p>
          }
          <div class="flex justify-end gap-2">
            <button type="button" class="btn btn-ghost btn-sm" [disabled]="busy" (click)="refuse()">Don't allow</button>
            <button type="button" class="btn btn-primary btn-sm" [disabled]="busy || !number" (click)="allow()">Allow</button>
          </div>
        </div>
      </div>
    }
  `
})
export class SealedDevicesComponent implements OnInit, OnDestroy {
  private readonly records = sealedSettings()!;
  private readonly dialog = inject(DialogService);
  private readonly toast = inject(ToastService);
  private readonly changes = inject(ChangeDetectorRef);

  view: SealedDevicesView | null = null;
  waiting: WaitingDevice[] = [];
  checking: WaitingDevice | null = null;
  number: string | null = null;
  private readonly answered = new Set<string>();
  /** Counts what has been done here, to tell a list fetched before it. */
  private actions = 0;
  allowName = '';
  renaming = '';
  newName = '';
  /** Null where this device cannot be woken, or has nothing to be woken for. */
  waking: Exclude<WakingState, 'unsupported' | 'unpaired'> | null = null;
  private wakingKnown = false;
  busy = false;
  error = '';

  private timer: ReturnType<typeof setTimeout> | null = null;
  private gone = false;

  async ngOnInit(): Promise<void> {
    await this.load();
    void this.watch();
  }

  ngOnDestroy(): void {
    this.gone = true;
    if (this.timer) clearTimeout(this.timer);
  }

  get anyBehind(): boolean {
    return !!this.view?.devices.some((row) => row.behind);
  }

  kindName(device: string): string {
    return KINDS[kindOf(device)] ?? 'Device';
  }

  title(row: SealedDeviceRow): string {
    return row.name ?? `${this.kindName(row.device)} ${row.device.split('-')[1] ?? ''}`.trim();
  }

  private async load(): Promise<void> {
    try {
      this.view = await this.records.devices();
    } catch (error) {
      this.fail(error);
    }
    this.changes.markForCheck();
  }

  private async lookAtWaking(): Promise<void> {
    try {
      const state = await this.records.waking.state();
      this.waking = state === 'unsupported' || state === 'unpaired' ? null : state;
      this.wakingKnown = true;
    } catch (error) {
      // Without a connection it cannot be changed either: `watch` asks again.
      console.warn('[sealed] it is not known whether this device is woken for ABDM', error);
      this.waking = null;
      this.wakingKnown = false;
    }
    this.changes.markForCheck();
  }

  async switchWaking(): Promise<void> {
    await this.act(async () => {
      try {
        await (this.waking === 'on' ? this.records.waking.turnOff() : this.records.waking.turnOn());
      } finally {
        await this.lookAtWaking();
      }
    });
  }

  /** Looks for new devices, and for the number of the one being checked. */
  private async watch(): Promise<void> {
    // The dialog can be closed, or moved to another device, while either answer is on its way:
    // a number belongs only to the request it was asked for.
    const request = this.checking?.request;
    try {
      const waiting = await this.records.waiting();
      this.waiting = waiting.filter((one) => !this.answered.has(one.request));
      if (request && !this.number) {
        const number = await this.records.number(request);
        if (this.checking?.request === request) this.number = number;
      }
      // So that the mark goes as soon as a device catches up.
      if (this.anyBehind && !this.busy) {
        const before = this.actions;
        const view = await this.records.devices();
        // Something done meanwhile has read a newer list than this one.
        if (before === this.actions) this.view = view;
      }
    } catch (error) {
      // No connection: nothing is waiting here.
      if (request && this.checking?.request === request) {
        this.fail(error);
        this.checking = null;
      }
    }
    // Opened just after a reload, before the sign-in was back.
    if (!this.view && !this.gone) {
      await this.load();
      if (this.view) this.error = '';
    }
    if (!this.wakingKnown) await this.lookAtWaking();
    this.changes.markForCheck();
    if (!this.gone) this.timer = setTimeout(() => void this.watch(), LOOK_EVERY);
  }

  async look(one: WaitingDevice): Promise<void> {
    await this.act(async () => {
      await this.records.review(one.request);
      this.checking = one;
      this.number = null;
      this.allowName = '';
    });
  }

  later(): void {
    this.checking = null;
  }

  async allow(): Promise<void> {
    const request = this.checking!.request;
    await this.act(async () => {
      const { unnamed } = await this.records.allow(request, this.allowName);
      this.checking = null;
      this.settle(request);
      if (unnamed) this.toast.show(`Allowed, but not named: ${unnamed}`, 'warning');
      else this.toast.success('Allowed. It opens your records now.');
      await this.load();
    });
  }

  async refuse(): Promise<void> {
    const request = this.checking!.request;
    await this.act(async () => {
      await this.records.refuse(request);
      this.checking = null;
      this.settle(request);
    });
  }

  /** Allowed or refused: a list fetched before that must not bring it back. */
  private settle(request: string): void {
    this.answered.add(request);
    this.waiting = this.waiting.filter((one) => one.request !== request);
  }

  rename(row: SealedDeviceRow): void {
    this.renaming = row.device;
    this.newName = row.name ?? '';
  }

  async saveName(row: SealedDeviceRow): Promise<void> {
    await this.act(async () => {
      await this.records.rename(row.device, this.newName);
      this.renaming = '';
      await this.load();
    });
  }

  async remove(row: SealedDeviceRow): Promise<void> {
    const sure = await this.dialog.open({
      title: `Remove ${this.title(row)}?`,
      message: kindOf(row.device) === 'connector'
        ? 'It gets nothing new from now on. It keeps the records it already holds.'
        : 'It gets nothing new from now on, and can no longer open the records it already holds.',
      type: 'confirm', confirmText: 'Remove', cancelText: 'Cancel'
    });
    if (!sure) return;
    await this.act(async () => {
      await this.records.remove(row.device);
      await this.load();
    });
  }

  async copyLink(): Promise<void> {
    await navigator.clipboard.writeText(`${location.origin}/app.html?organisation=${this.view!.organisation}`);
    this.toast.success('Sign-in link copied.');
  }

  async newCodes(): Promise<void> {
    const password = await this.dialog.askPassword({
      title: 'Make new recovery codes', message: 'The old codes stop working. Enter your password to carry on.',
      passwordLabel: 'Your password', confirmText: 'Make new codes', cancelText: 'Cancel'
    });
    if (!password) return;
    await this.act(async () => {
      try {
        await this.records.newRecoveryCodes(password);
      } finally {
        // Shown even if old ones could not be ended: the new ones already work.
        await this.load();
      }
    });
  }

  async copyCodes(): Promise<void> {
    try {
      await navigator.clipboard.writeText(recoveryText(this.view!.organisation, this.view!.newCodes!));
      this.toast.success('Copied. Paste them somewhere only you can open, such as a password manager.');
    } catch {
      this.toast.error('They could not be copied. Download or print them instead.');
    }
  }

  downloadCodes(): void {
    download(`nalamdesk-recovery-codes-${this.view!.organisation}.pdf`,
      recoverySheet(this.view!.organisation, this.view!.newCodes!, new Date()) as BlobPart, 'application/pdf');
  }

  print(): void {
    window.print();
  }

  async codesSaved(): Promise<void> {
    await this.act(async () => {
      await this.records.codesSaved();
      await this.load();
    });
  }

  async exportRecords(): Promise<void> {
    const password = await this.dialog.askPassword({
      title: 'Export the records',
      message: 'Choose a password for the file, 12 characters or more. Anyone with both can read every record.',
      passwordLabel: 'Password for the file', confirmText: 'Export', cancelText: 'Cancel'
    });
    if (!password) return;
    await this.act(async () => {
      download(`nalamdesk-records-${today()}.ndexport`, await this.records.exportRecords(password) as BlobPart, 'application/octet-stream');
    });
  }

  async accessLog(): Promise<void> {
    await this.act(async () => {
      // The mark at the start tells a spreadsheet the names are UTF-8.
      download(`nalamdesk-access-log-${today()}.csv`, `\ufeff${await this.records.accessLog()}`, 'text/csv;charset=utf-8');
    });
  }

  private fail(error: unknown): void {
    this.error = String((error as Error)?.message ?? error);
  }

  private async act(work: () => Promise<void>): Promise<void> {
    this.busy = true;
    this.actions++;
    this.error = '';
    this.changes.markForCheck();
    try {
      await work();
    } catch (error) {
      this.fail(error);
    } finally {
      this.busy = false;
      this.changes.markForCheck();
    }
  }
}
