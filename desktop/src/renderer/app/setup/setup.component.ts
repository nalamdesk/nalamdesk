import { Component, OnInit, NgZone } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { AuthService } from '../services/auth.service';
import { DialogService } from '../shared/services/dialog.service';
import { ToastService } from '../shared/services/toast.service';
import { jsPDF } from 'jspdf';
import { parseJoinLink } from '../../../shared/join-link';
import { TERMS_VERSION } from '../../../shared/terms';
import { LegalLinksComponent } from '../shared/components/legal-links.component';

const CONNECT_ERRORS: Record<string, string> = {
  INVALID_ADDRESS: 'Enter the server address, for example nalamdesk.myclinic.in or 192.168.1.20:3443.',
  INVALID_CODE: 'That join code is not valid or has expired. Ask an admin for a new one.',
  UNREACHABLE: 'Cannot reach that server. Check the address and that this computer is on the clinic network.',
  WRONG_SERVER: 'The server at that address is not the one this join code is for. Check the address with your admin.',
  CLIENT_UPGRADE_REQUIRED: 'This NalamDesk is older than the server. Update NalamDesk, then connect again.',
  SERVER_UPGRADE_REQUIRED: 'The server runs an older NalamDesk. Ask your admin to upgrade it.',
  NOT_A_NALAMDESK_SERVER: 'That address does not answer as a NalamDesk Server.',
  TOO_MANY_ATTEMPTS: 'Too many wrong codes. Wait a few minutes and try again.',
  SECURE_STORAGE_UNAVAILABLE: 'This computer\'s keychain is not available, so the connection cannot be stored safely.',
  ALREADY_SET_UP: 'This computer already holds a clinic vault, so it cannot also join a server.'
};

/** The clinic's server cuts an expired link off without a word, so that reads as not reachable. */
const LINK_ERRORS: Record<string, string> = {
  INVALID_CODE: 'That join link is not valid or has expired. Ask an admin for a new one.',
  UNREACHABLE: 'Could not join with that link. It may have expired or been used already. Also check your internet connection, and that the clinic computer is on.'
};

/** A recovery code in the app's own form: four groups of eight, in capitals. */
function asWritten(code: string): string {
  const hex = code.replace(/[\s-]/g, '').toUpperCase();
  return /^[0-9A-F]{32}$/.test(hex) ? hex.match(/.{8}/g)!.join('-') : code;
}

const HOSTED_ERRORS: Record<string, string> = {
  INVALID_ADDRESS: 'Enter the https address you open in your browser, for example records.myclinic.in.',
  UNREACHABLE: 'Cannot reach that address. Check it and your internet connection.',
  NOT_HOSTED: 'That address is not a NalamDesk hosted service.',
  ALREADY_SET_UP: 'This computer already holds a clinic vault, so it cannot also connect to a hosted organisation.',
  NOT_AVAILABLE: 'This version of NalamDesk cannot connect to hosted organisations.'
};

export function hostedErrorMessage(error?: string): string {
  return (error && HOSTED_ERRORS[error]) || 'Could not connect. Try again.';
}

export function connectErrorMessage(error?: string, byLink = false): string {
  return (error && ((byLink && LINK_ERRORS[error]) || CONNECT_ERRORS[error])) || 'Could not connect. Try again or ask your admin for a new code.';
}

@Component({
  selector: 'app-setup',
  standalone: true,
  imports: [CommonModule, FormsModule, LegalLinksComponent],
  template: `
    <div class="min-h-screen flex items-center justify-center bg-gray-900 text-white p-6">
      <div class="bg-gray-800 rounded-lg shadow-2xl w-full max-w-2xl border border-gray-700 overflow-hidden">
        
        <!-- Header -->
        <div class="bg-gray-800 p-6 border-b border-gray-700">
          <h2 class="text-2xl font-bold text-blue-400">NalamDesk Setup</h2>
          <div class="flex flex-wrap mt-4 items-center gap-x-2 gap-y-1 text-sm text-gray-400">
            <div [class.text-blue-500]="step >= 1" [class.font-bold]="step === 1">1. Welcome</div>
            <div>&rsaquo;</div>
            <div [class.text-blue-500]="step >= 2" [class.font-bold]="step === 2">2. Secure Vault</div>
            <div>&rsaquo;</div>
            <div [class.text-blue-500]="step >= 3" [class.font-bold]="step === 3">3. Clinic Info</div>
             <div>&rsaquo;</div>
            <div [class.text-blue-500]="step >= 4" [class.font-bold]="step === 4">4. Recovery</div>
          </div>
        </div>

        <!-- Body -->
        <div class="p-8">
          
          <!-- Step 1: Welcome / Recvoery -->
          <div *ngIf="step === 1">
            <form *ngIf="showCloudRestore" (ngSubmit)="findCloudCopies()" data-testid="cloud-restore">
                <h3 class="text-xl font-semibold mb-2 text-white">Restore from NalamDesk Cloud</h3>
                <p class="text-gray-300 mb-4 text-sm">Enter your clinic's recovery code. You choose a copy, then restore it.</p>
                <label for="cloud-restore-code" class="block text-gray-300 text-sm mb-1">Recovery Code</label>
                <input id="cloud-restore-code" name="cloudCode" type="password" [(ngModel)]="restoreRecoveryCode" autocomplete="off"
                    (ngModelChange)="cloudCopies = null"
                    class="w-full bg-gray-700 border border-gray-600 rounded px-3 py-2 text-white font-mono">
                <p *ngIf="restoreError" aria-live="polite" class="text-red-400 text-sm mt-2">{{restoreError}}</p>
                <p *ngIf="cloudCopies && !cloudCopies.length" class="text-gray-400 text-sm mt-2">No copies are stored for this code yet.</p>
                <ul *ngIf="cloudCopies?.length" class="space-y-2 mt-4 max-h-60 overflow-y-auto pr-2">
                    <li *ngFor="let copy of cloudCopies" class="flex items-center justify-between p-3 bg-gray-700 rounded border border-gray-600">
                        <span class="text-sm text-white">{{ copy.uploadedAt | date:'medium' }}
                            <span class="text-xs text-gray-400">&bull; {{ (copy.bytes / 1024 / 1024) | number:'1.1-2' }} MB</span></span>
                        <button type="button" (click)="downloadCloudCopy(copy.versionId)" [disabled]="isFetchingCloud"
                            class="px-3 py-1 bg-green-600 hover:bg-green-700 text-white text-xs rounded font-medium disabled:opacity-50">
                            Download
                        </button>
                    </li>
                </ul>
                <div class="flex justify-between items-center border-t border-gray-700 pt-4 mt-6">
                    <button type="button" (click)="showCloudRestore = false; restoreError = ''" class="text-gray-400 hover:text-white text-sm">Back</button>
                    <button type="submit" [disabled]="isFetchingCloud || !restoreRecoveryCode"
                        class="px-4 py-2 bg-blue-600 hover:bg-blue-700 rounded text-white text-sm disabled:opacity-50">
                        {{ isFetchingCloud ? 'Working…' : 'Find my backups' }}
                    </button>
                </div>
            </form>

            <ng-container *ngIf="!showCloudRestore">
            <div *ngIf="hasBackups; else freshSetup">
                <div class="bg-blue-900/30 border border-blue-700 p-4 rounded mb-6">
                    <h3 class="text-xl font-bold text-blue-400 flex items-center gap-2">
                        <svg xmlns="http://www.w3.org/2000/svg" class="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                           <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                        </svg>
                        Recovery Available
                    </h3>
                    <p class="text-gray-300 mt-2 text-sm">
                        We detected existing backups on this computer. You can restore your data or start fresh.
                    </p>
                </div>

                <div class="mb-4">
                    <button (click)="selectExternalBackup()"
                        class="mb-4 px-4 py-2 bg-blue-600 hover:bg-blue-700 rounded text-white text-sm">
                        Choose Backup File…
                    </button>
                    <label for="restore-recovery-code" class="block text-gray-300 text-sm mb-1">Recovery Code</label>
                    <input id="restore-recovery-code" type="password" [(ngModel)]="restoreRecoveryCode" autocomplete="off"
                        placeholder="Required to validate and restore the encrypted vault"
                        class="w-full bg-gray-700 border border-gray-600 rounded px-3 py-2 text-white">
                    <p *ngIf="restoreError" aria-live="polite" class="text-red-400 text-sm mt-2">{{restoreError}}</p>
                </div>

                <div class="space-y-3 mb-8 max-h-60 overflow-y-auto pr-2">
                    <div *ngFor="let b of localBackups" class="flex items-center justify-between p-3 bg-gray-700 rounded border border-gray-600 hover:bg-gray-650 transition-colors">
                        <div>
                            <div class="font-medium text-white text-sm">{{b.name}}</div>
                            <div class="text-xs text-gray-400">{{b.createdTime | date:'medium'}} &bull; {{ (b.size / 1024 / 1024) | number:'1.1-2' }} MB</div>
                            <div *ngIf="b.warning" class="text-xs text-amber-400 mt-1">{{b.warning}}</div>
                        </div>
                        <button (click)="restoreLocal(b.path)" 
                            [disabled]="isRestoring || !restoreRecoveryCode || !b.recoverable"
                            class="px-3 py-1 bg-green-600 hover:bg-green-700 text-white text-xs rounded font-medium disabled:opacity-50">
                            {{ isRestoring ? 'Restoring...' : 'Restore' }}
                        </button>
                    </div>
                </div>
                
                <div class="flex justify-between items-center border-t border-gray-700 pt-4">
                    <button (click)="hasBackups = false" class="text-gray-400 hover:text-white text-sm">
                        Ignore & Start Fresh
                    </button>
                    <button *ngIf="cloudRestoreAvailable" type="button" (click)="showCloudRestore = true" class="text-blue-400 hover:text-blue-300 text-sm">
                        Restore from NalamDesk Cloud
                    </button>
                </div>
            </div>

            <ng-template #freshSetup>
                <h3 class="text-xl font-semibold mb-4 text-white">Welcome to NalamDesk!</h3>
                <p class="text-gray-300 mb-4">
                Thank you for choosing NalamDesk for your practice.
                </p>
                <p class="text-gray-300 mb-6">
                This setup wizard will help you:
                </p>
                <ul class="list-disc list-inside text-gray-400 mb-8 space-y-2">
                <li>Create the administrator login and a device-protected local vault.</li>
                <li>Configure your Clinic details.</li>
                <li>Generate a Recovery Code for restoring the encrypted vault on a new device.</li>
                </ul>
                <div class="flex gap-3">
                  <button (click)="step = 2" class="px-6 py-2 bg-blue-600 hover:bg-blue-700 rounded text-white font-medium">
                    Get Started
                  </button>
                  <button (click)="selectExternalBackup()" class="px-6 py-2 bg-gray-700 hover:bg-gray-600 border border-gray-600 rounded text-white font-medium">
                    Restore Backup File…
                  </button>
                </div>
                <p *ngIf="cloudRestoreAvailable" class="mt-4 text-sm text-gray-400">
                  Backed up to NalamDesk Cloud?
                  <button type="button" (click)="showCloudRestore = true" class="text-blue-400 hover:text-blue-300 underline" data-testid="cloud-restore-start">
                    Restore from the cloud
                  </button>
                </p>
                <p *ngIf="hostedAvailable" class="mt-6 text-sm text-gray-400">
                  Is your organisation hosted by NalamDesk?
                  <button type="button" (click)="step = HOSTED_STEP" class="text-blue-400 hover:text-blue-300 underline" data-testid="connect-hosted-start">
                    Connect this computer to it
                  </button>
                </p>
                <p *ngIf="canConnectToServer" class="mt-6 text-sm text-gray-400">
                  Your clinic or hospital runs a NalamDesk Server?
                  <button type="button" (click)="step = CONNECT_STEP" class="text-blue-400 hover:text-blue-300 underline" data-testid="connect-server-start">
                    Connect this computer to it
                  </button>
                </p>
            </ng-template>
            </ng-container>
          </div>

          <!-- Connect to a NalamDesk Server (#194) -->
          <form *ngIf="step === CONNECT_STEP" (ngSubmit)="connectToServer()" data-testid="connect-server-form">
            <h3 class="text-xl font-semibold mb-2 text-white">Connect to a NalamDesk Server</h3>
            <p class="text-gray-300 mb-6 text-sm">
              Patient records stay on the server; this computer keeps none. Ask an admin for a join code,
              or for a join link if you are away from the clinic (each works once, for 15 minutes).
            </p>
            <div class="space-y-4">
              <div *ngIf="!joinLinkHost">
                <label for="server-url" class="block text-gray-400 text-sm mb-1">Server address</label>
                <input id="server-url" name="serverUrl" [(ngModel)]="serverUrl" placeholder="nalamdesk.myclinic.in or 192.168.1.20:3443"
                  autocomplete="off" spellcheck="false" class="w-full bg-gray-700 border border-gray-600 rounded px-3 py-2 text-white">
              </div>
              <div>
                <label for="server-join-code" class="block text-gray-400 text-sm mb-1">Join code or link</label>
                <input id="server-join-code" name="joinCode" [(ngModel)]="joinCode" placeholder="XXXXX-XXXXX-XXXXX-XXXXX"
                  autocomplete="off" spellcheck="false" class="w-full bg-gray-700 border border-gray-600 rounded px-3 py-2 text-white font-mono tracking-wider"
                  [class.uppercase]="!joinLinkHost">
                <p *ngIf="joinLinkHost" class="mt-2 text-sm text-yellow-200 break-all" data-testid="join-link-host">
                  This link connects this computer to <span class="font-mono">{{ joinLinkHost }}</span>.
                  Continue only if your clinic sent it to you.
                </p>
              </div>
              <div>
                <label for="server-device-name" class="block text-gray-400 text-sm mb-1">Name for this computer</label>
                <input id="server-device-name" name="deviceName" [(ngModel)]="deviceName" maxlength="100" placeholder="Reception 1"
                  class="w-full bg-gray-700 border border-gray-600 rounded px-3 py-2 text-white">
              </div>
              <p *ngIf="connectError" aria-live="polite" class="text-red-400 text-sm">{{ connectError }}</p>
              <p *ngIf="connectedTo" aria-live="polite" class="text-green-400 text-sm">Connected to {{ connectedTo }}. Restarting NalamDesk…</p>
            </div>
            <div class="mt-8 flex justify-between">
              <button type="button" (click)="step = 1" class="text-gray-400 hover:text-white" [disabled]="isConnecting">Back</button>
              <button type="submit" [disabled]="isConnecting || (!serverUrl && !joinLinkHost) || !joinCode || !!connectedTo"
                class="px-6 py-2 bg-blue-600 hover:bg-blue-700 rounded text-white font-medium disabled:opacity-50 disabled:cursor-not-allowed">
                {{ isConnecting ? 'Connecting…' : 'Connect' }}
              </button>
            </div>
          </form>

          <!-- Connect to an organisation hosted by NalamDesk -->
          <form *ngIf="step === HOSTED_STEP" (ngSubmit)="connectToHosted()" data-testid="connect-hosted-form">
            <h3 class="text-xl font-semibold mb-2 text-white">Connect to a hosted organisation</h3>
            <p class="text-gray-300 mb-6 text-sm">
              This computer becomes one of your organisation's devices. NalamDesk restarts, then asks for your Organisation ID,
              username and password, and an administrator allows it.
            </p>
            <label for="hosted-address" class="block text-gray-400 text-sm mb-1">Address of the hosted service</label>
            <input id="hosted-address" name="hostedAddress" [(ngModel)]="hostedAddress" placeholder="The address you open in your browser"
              autocomplete="off" spellcheck="false" class="w-full bg-gray-700 border border-gray-600 rounded px-3 py-2 text-white">
            <p *ngIf="hostedError" aria-live="polite" class="text-red-400 text-sm mt-2">{{ hostedError }}</p>
            <p *ngIf="hostedConnected" aria-live="polite" class="text-green-400 text-sm mt-2">Found it. Restarting NalamDesk…</p>
            <div class="mt-8 flex justify-between">
              <button type="button" (click)="step = 1" class="text-gray-400 hover:text-white" [disabled]="isConnecting">Back</button>
              <button type="submit" [disabled]="isConnecting || !hostedAddress.trim() || hostedConnected"
                class="px-6 py-2 bg-blue-600 hover:bg-blue-700 rounded text-white font-medium disabled:opacity-50 disabled:cursor-not-allowed">
                {{ isConnecting ? 'Checking…' : 'Connect' }}
              </button>
            </div>
          </form>

          <!-- Step 2: Administrator password -->
          <div *ngIf="step === 2">
            <h3 class="text-xl font-semibold mb-4 text-white">Create Administrator Password</h3>
            <div class="bg-yellow-900/30 border border-yellow-700 text-yellow-200 p-4 rounded mb-6 text-sm">
              <span class="font-bold">IMPORTANT:</span> This password signs in the administrator.
              The local vault is protected by this device, and recovery uses the separate Recovery Code generated in Step 4.
            </div>

            <div class="space-y-4">
              <!-- #260: the login is always "admin"; say so before the password is chosen. -->
              <div>
                <label class="block text-gray-400 text-sm mb-1" for="setup-admin-username">Username</label>
                <input id="setup-admin-username" data-testid="setup-admin-username" type="text" [value]="adminUsername" readonly
                  class="w-full bg-gray-800 border border-gray-600 rounded px-3 py-2 text-gray-300 font-mono cursor-not-allowed">
                <p class="text-gray-500 text-xs mt-1">You sign in with this username and the password below. It can't be changed.</p>
              </div>
              <div>
                <label class="block text-gray-400 text-sm mb-1">Administrator Password</label>
                <input type="password" [(ngModel)]="password" class="w-full bg-gray-700 border border-gray-600 rounded px-3 py-2 text-white">
              </div>
              <div>
                <label class="block text-gray-400 text-sm mb-1">Confirm Password</label>
                <input type="password" [(ngModel)]="confirmPassword" class="w-full bg-gray-700 border border-gray-600 rounded px-3 py-2 text-white">
              </div>
            </div>
            
            <div class="mt-8 flex justify-between">
              <button (click)="step = 1" class="text-gray-400 hover:text-white">Back</button>
              <button 
                (click)="step = 3" 
                [disabled]="!password || password !== confirmPassword || password.length < 6"
                class="px-6 py-2 bg-blue-600 hover:bg-blue-700 rounded text-white font-medium disabled:opacity-50 disabled:cursor-not-allowed">
                Next
              </button>
            </div>
          </div>

          <!-- Step 3: Clinic Details -->
          <div *ngIf="step === 3">
            <h3 class="text-xl font-semibold mb-4 text-white">Clinic Details</h3>
            
            <div class="space-y-4">
              <div>
                <label class="block text-gray-400 text-sm mb-1">Clinic Name</label>
                <input type="text" [(ngModel)]="clinicName" class="w-full bg-gray-700 border border-gray-600 rounded px-3 py-2 text-white">
              </div>
              <div>
                <label class="block text-gray-400 text-sm mb-1">Doctor Name</label>
                <input type="text" [(ngModel)]="doctorName" class="w-full bg-gray-700 border border-gray-600 rounded px-3 py-2 text-white">
              </div>
              <div>
                <span class="block text-gray-400 text-sm mb-1">Practice standards</span>
                <div class="grid grid-cols-2 gap-2">
                  <button type="button" (click)="standardsMode = 'india_abdm'"
                          [class.ring-2]="standardsMode === 'india_abdm'"
                          class="text-left bg-gray-700 border border-gray-600 rounded px-3 py-2 ring-blue-500">
                    <span class="block text-white text-sm font-medium">India · ABDM</span>
                    <span class="block text-gray-400 text-xs mt-0.5">1-0-1 · °F · ABHA first</span>
                  </button>
                  <button type="button" (click)="standardsMode = 'international'"
                          [class.ring-2]="standardsMode === 'international'"
                          class="text-left bg-gray-700 border border-gray-600 rounded px-3 py-2 ring-blue-500">
                    <span class="block text-white text-sm font-medium">International</span>
                    <span class="block text-gray-400 text-xs mt-0.5">BID · °C · MRN first</span>
                  </button>
                </div>
                <p class="text-gray-500 text-xs mt-1">Display and export lens only. Records stay canonical; changeable later in Settings.</p>
              </div>
            </div>

            <div class="mt-6 rounded border border-gray-600 p-4 text-sm text-gray-300" data-testid="setup-terms">
              <p class="font-semibold text-white">Terms and disclaimer</p>
              <p class="mt-1 text-xs">
                NalamDesk is beta software, provided "as is" without warranty of any kind. It does not give medical advice.
                The clinic is responsible for clinical decisions, patient data and backups. To the maximum extent permitted
                by law, NalamDesk accepts no liability for any loss or damage.
              </p>
              <p class="mt-2 text-xs text-blue-300"><app-legal-links></app-legal-links></p>
              <label class="mt-3 flex items-start gap-2 cursor-pointer">
                <input type="checkbox" class="mt-0.5" [(ngModel)]="acceptedTerms" data-testid="setup-accept-terms">
                <span>I have read and accept the Terms of Use and Privacy Policy, for myself and for this clinic.</span>
              </label>
            </div>

            <div class="mt-8 flex justify-between">
              <button (click)="step = 2" class="text-gray-400 hover:text-white">Back</button>
              <button 
                (click)="finishSetup()" 
                [disabled]="!clinicName || !doctorName || !acceptedTerms || isSubmitting"
                class="px-6 py-2 bg-blue-600 hover:bg-blue-700 rounded text-white font-medium disabled:opacity-50 disabled:cursor-not-allowed">
                {{ isSubmitting ? 'Securing Vault...' : 'Save & Secure' }}
              </button>
            </div>
          </div>

           <!-- Step 4: Recovery Code (Success) -->
          <div *ngIf="step === 4">
            <h3 class="text-xl font-semibold mb-4 text-green-400 flex items-center gap-2">
              <svg xmlns="http://www.w3.org/2000/svg" class="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
              Setup Complete!
            </h3>

            <p class="text-gray-300 text-sm mb-4" data-testid="setup-done-username">
              Sign in with username <span class="font-mono font-bold text-white">{{ adminUsername }}</span> and the password you just set.
            </p>
            <div class="bg-gray-700 p-6 rounded-lg text-center mb-6 border border-gray-600">
               <p class="text-gray-400 text-sm mb-2">YOUR RECOVERY CODE</p>
               <div class="text-2xl font-mono text-white tracking-widest font-bold select-all bg-gray-900 p-4 rounded border border-gray-500">
                 {{ recoveryCode }}
               </div>
               <p class="text-red-400 text-xs mt-3">
                 SAVE THIS CODE! It is required to recover the encrypted vault on a new or reset device.
               </p>
            </div>

            <div class="flex gap-4 justify-center">
                 <button (click)="downloadRecoveryPDF()" class="flex items-center gap-2 px-4 py-2 bg-gray-600 hover:bg-gray-500 rounded text-white">
                    <svg xmlns="http://www.w3.org/2000/svg" class="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
                    </svg>
                    Download PDF
                 </button>
                 <button (click)="goToDashboard()" class="px-6 py-2 bg-blue-600 hover:bg-blue-700 rounded text-white font-medium">
                    Go to Dashboard
                 </button>
            </div>
          </div>

        </div>
      </div>
    </div>
  `
})
export class SetupComponent implements OnInit {
  step = 1;
  readonly CONNECT_STEP = 10;
  /** The built-in administrator login that setup creates (#260). */
  readonly adminUsername = 'admin';

  // Client mode (#194)
  readonly canConnectToServer = !!(globalThis as any).electron?.connectToServer;
  serverUrl = '';
  joinCode = '';
  deviceName = '';
  isConnecting = false;
  connectError = '';
  connectedTo = '';

  // A hosted organisation: offered only by a build that carries its screens.
  readonly HOSTED_STEP = 11;
  hostedAvailable = false;
  hostedAddress = '';
  hostedError = '';
  hostedConnected = false;

  password = '';
  confirmPassword = '';
  clinicName = '';
  doctorName = '';
  standardsMode: 'india_abdm' | 'international' = 'india_abdm';

  acceptedTerms = false;
  isSubmitting = false;
  recoveryCode = '';

  // Recovery State
  hasBackups = false;
  showCloudRestore = false;
  cloudRestoreAvailable = false;
  cloudCopies: { versionId: string; bytes: number; uploadedAt: number }[] | null = null;
  isFetchingCloud = false;
  localBackups: any[] = [];
  isRestoring = false;
  restoreRecoveryCode = '';
  restoreError = '';

  constructor(private authService: AuthService, private router: Router, private ngZone: NgZone, private dialogService?: DialogService, private toastService?: ToastService) { }

  ngOnInit() {
    this.checkRecovery();
    this.checkCloudRestore();
    this.checkHosted();
  }

  async checkHosted() {
    try {
      const available = await (globalThis as any).electron?.hostedOrganisation?.available();
      this.ngZone.run(() => { this.hostedAvailable = !!available; });
    } catch { /* the usual setup still works */ }
  }

  async connectToHosted() {
    this.isConnecting = true;
    this.hostedError = '';
    try {
      const result = await (window as any).electron.hostedOrganisation.connect({ address: this.hostedAddress });
      this.ngZone.run(() => {
        if (result?.ok) this.hostedConnected = true;
        else this.hostedError = hostedErrorMessage(result?.error);
      });
    } catch {
      this.ngZone.run(() => { this.hostedError = hostedErrorMessage(); });
    } finally {
      this.ngZone.run(() => { this.isConnecting = false; });
    }
  }

  async checkCloudRestore() {
    try {
      const available = await (globalThis as any).electron?.cloudBackup?.available();
      this.ngZone.run(() => { this.cloudRestoreAvailable = !!available; });
    } catch { /* the file restore still works */ }
  }

  async findCloudCopies() {
    await this.cloudRestoreStep(async (bridge) => {
      const result = await bridge.listCopies({ recoveryCode: this.restoreRecoveryCode });
      if (!result.ok) throw new Error(result.error);
      this.ngZone.run(() => { this.cloudCopies = result.value; });
    });
  }

  /** Downloads one copy and hands it to the same restore as a backup file. */
  async downloadCloudCopy(versionId: string) {
    await this.cloudRestoreStep(async (bridge) => {
      const result = await bridge.downloadCopy({ recoveryCode: this.restoreRecoveryCode, versionId });
      if (!result.ok) throw new Error(result.error);
      this.ngZone.run(() => {
        // The cloud takes the code however it was typed; restoring needs it as the app wrote it.
        this.restoreRecoveryCode = asWritten(this.restoreRecoveryCode);
        this.localBackups = [{
          name: result.value.name, path: result.value.path, createdTime: new Date(),
          size: this.cloudCopies?.find((copy) => copy.versionId === versionId)?.bytes ?? 0,
          format: 'bundle-v1', recoverable: true
        }, ...this.localBackups];
        this.hasBackups = true;
        this.showCloudRestore = false;
      });
    });
  }

  private async cloudRestoreStep(work: (bridge: any) => Promise<void>) {
    this.isFetchingCloud = true;
    this.restoreError = '';
    try {
      await work((window as any).electron.cloudBackup);
    } catch (e: any) {
      this.ngZone.run(() => { this.restoreError = e?.message || 'Could not reach cloud backup.'; });
    } finally {
      this.ngZone.run(() => { this.isFetchingCloud = false; });
    }
  }

  /** The server a pasted join link leads to, shown before it is used. */
  get joinLinkHost(): string | null {
    return parseJoinLink(this.joinCode)?.host ?? null;
  }

  async connectToServer() {
    this.isConnecting = true;
    this.connectError = '';
    try {
      const result = await (window as any).electron.connectToServer({
        serverUrl: this.serverUrl,
        code: this.joinCode,
        deviceName: this.deviceName
      });
      this.ngZone.run(() => {
        if (result?.ok) this.connectedTo = result.serverUrl;
        else this.connectError = connectErrorMessage(result?.error, !!this.joinLinkHost);
      });
    } catch {
      this.ngZone.run(() => { this.connectError = connectErrorMessage('JOIN_FAILED'); });
    } finally {
      this.ngZone.run(() => { this.isConnecting = false; });
    }
  }

  async checkRecovery() {
    // Only electron has recovery capability
    if ((globalThis as any).electron) {
      try {
        const status = await (window as any).electron.getRecoveryStatus();
        this.ngZone.run(() => {
          if (status.hasBackups && !status.isSetup) {
            this.hasBackups = true;
            this.localBackups = status.backups || [];
          }
        });
      } catch (e) {
        console.error('Failed to check recovery status', e);
      }
    }
  }

  async restoreLocal(path: string) {
    if (!this.restoreRecoveryCode) {
      this.restoreError = 'Enter the Recovery Code for this backup.';
      return;
    }
    const confirmed = await this.dialogService?.open({
      title: 'Restore this backup?',
      message: 'The backup will be validated first. The current vault will be snapshotted before replacement.',
      type: 'confirm',
      confirmText: 'Restore',
      cancelText: 'Cancel'
    });
    if (!confirmed) return;

    this.isRestoring = true;
    this.restoreError = '';
    try {
      const result = await window.electron.restoreSystemBackup({ path, recoveryCode: this.restoreRecoveryCode });
      this.restoreRecoveryCode = '';
      if (!result.success) throw new Error(result.error || 'Restore failed');
    } catch (e: any) {
      console.error(e);
      this.isRestoring = false;
      const code = e?.message || 'Restore failed';
      this.restoreError = code === 'LEGACY_DATABASE_ONLY_BACKUP'
        ? 'This legacy database-only backup is missing recovery metadata and cannot be restored on a clean device.'
        : code === 'INVALID_RECOVERY_CODE'
          ? 'The Recovery Code is incorrect for this backup.'
          : `Restore failed: ${code}`;
    }
  }

  async selectExternalBackup() {
    try {
      const selected = await window.electron.backup.selectRestoreBundle();
      if (!selected) return;
      const legacy = selected.name.toLowerCase().endsWith('.db');
      this.localBackups = [{
        name: selected.name,
        path: selected.path,
        createdTime: new Date(),
        size: 0,
        format: legacy ? 'legacy-database-only' : 'bundle-v1',
        recoverable: !legacy,
        warning: legacy
          ? 'Legacy database-only backup: wrapped-key metadata is missing; clean-machine recovery is unavailable.'
          : undefined
      }, ...this.localBackups.filter(item => item.path !== selected.path)];
      this.hasBackups = true;
      this.restoreError = legacy
        ? 'This legacy backup can be identified, but cannot recover a clean device.'
        : '';
    } catch (e: any) {
      this.restoreError = e?.message || 'Unable to select the backup file.';
    }
  }

  async finishSetup() {
    this.isSubmitting = true;
    try {
      const result = await this.authService.setup({
        password: this.password,
        clinicDetails: {
          clinic_name: this.clinicName,
          doctor_name: this.doctorName,
          standards_mode: this.standardsMode,
          cloud_enabled: 0
        },
        adminDetails: {},
        termsVersion: this.acceptedTerms ? TERMS_VERSION : undefined
      });

      if (result.success && result.recoveryCode) {
        this.recoveryCode = result.recoveryCode;
        this.step = 4;
      } else {
        console.error(result.error);
        await this.dialogService?.open({
          title: 'Setup failed',
          message: result.error ? `Setup Failed: ${result.error}` : 'Setup Failed',
          type: 'error'
        });
      }
    } catch (e) {
      console.error(e);
      await this.dialogService?.open({
        title: 'Setup failed',
        message: 'Setup Failed',
        type: 'error'
      });
    } finally {
      this.isSubmitting = false;
    }
  }

  downloadRecoveryPDF() {
    const doc = new jsPDF();

    doc.setFontSize(22);
    doc.setTextColor(41, 128, 185); // Blue
    doc.text("NalamDesk Recovery Code", 20, 20);

    doc.setFontSize(12);
    doc.setTextColor(50, 50, 50);
    doc.text("Keep this document safe. This code restores access to your encrypted clinic vault.", 20, 40);

    doc.setDrawColor(200, 200, 200);
    doc.setFillColor(245, 245, 245);
    doc.roundedRect(20, 50, 170, 30, 3, 3, 'FD'); // Box

    doc.setFont("courier", "bold");
    doc.setFontSize(16);
    doc.setTextColor(0, 0, 0);
    doc.text(this.recoveryCode, 105, 68, { align: "center" });

    doc.setFont("helvetica", "normal");
    doc.setFontSize(10);
    doc.setTextColor(150, 150, 150);
    doc.text("Generated on: " + new Date().toLocaleString(), 20, 90);

    doc.save("nalamdesk-recovery-code.pdf");
  }

  async goToDashboard() {
    // Setup automatically calls ensureAdminUser which sets up DB.
    // But we are not technically "logged in" via session service yet in the Renderer (AuthService).
    // We should probably auto-login or redirect to login page (but nicely).
    // Let's redirect to login for security, merging into the new flow.
    // OR, since we just made the password, we can auto-login behind the scenes.

    // Auto-login attempt
    const res = await this.authService.login(this.adminUsername, this.password);
    if (res.success) {
      try {
        const acknowledgement = await this.authService.acknowledgeRecoveryCode(this.recoveryCode);
        if (acknowledgement.success) {
          this.router.navigate(['/dashboard']);
        } else {
          await this.dialogService?.open({
            title: 'Confirmation failed',
            message: 'Could not confirm the recovery code. Please try again.',
            type: 'error'
          });
        }
      } catch (error) {
        console.error(error);
        await this.dialogService?.open({
          title: 'Confirmation failed',
          message: 'Could not confirm the recovery code. Please try again.',
          type: 'error'
        });
      }
    } else {
      this.router.navigate(['/login']);
    }
  }
}
