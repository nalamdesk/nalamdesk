import { AfterViewChecked, Component, EventEmitter, Input, OnDestroy, OnInit, Output } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { jsPDF } from 'jspdf';
import { DataService } from '../services/api.service';
import { DialogDirective } from '../shared/directives/dialog.directive';
import { DialogService } from '../shared/services/dialog.service';
import { isPhone } from '../shared/phone';
import { AbhaDraftService } from './abha-draft.service';
import {
    ABHA_DECLARATIONS, ABHA_TERMS_TEXT, ABHA_TERMS_TITLE, abhaBeneficiaryConfirmation, abhaWorkerConfirmation
} from '../../../shared/abha-consent';

type AbhaStep = 'lookup' | 'find' | 'enroll' | 'otp' | 'contact' | 'address' | 'card';
type OtpMode = 'enroll' | 'login' | 'found';
type ContactKind = 'mobile' | 'email';
import { documentName, finishPrint, preparePrint } from '../shared/print/print';

/** One screen of the phone flow. Enrolment and the card take two each. */
type AbhaScreen = Exclude<AbhaStep, 'enroll'> | 'consent' | 'identity' | 'email';

/** ABDM's resend rule (CRT_ABHA_106): after 60 seconds, twice at most. */
export const ABHA_RESEND_WAIT_S = 60;
export const ABHA_RESEND_MAX = 2;

const NOT_FOUND_BY_MOBILE = 'ABHA details not found. We did not find any ABHA number linked to this mobile number. Please use an ABHA-linked mobile number.';

/**
 * What survives closing the dialog part way. Listed one by one so that the
 * Aadhaar number and the codes (identifier, otp, contactOtp) stay out.
 */
const DRAFT_FIELDS = [
    'step', 'demo', 'mockHint', 'address', 'verifiedAddress', 'foundName', 'codeVia', 'mobile',
    'findMobile', 'found', 'foundChoice', 'findTxn', 'txnId', 'otpMode', 'verifiedNumber', 'enrolled',
    'contactValue', 'contactTxn', 'emailOpen', 'emailVerified', 'suggestions', 'newAddress', 'card'
] as const;

/** NHA's rules for a chosen ABHA address (CRT_ABHA_112), checked on the whole address. */
export function abhaAddressRules(local: string, suffix: string): { text: string; met: boolean }[] {
    const length = (local + suffix).length;
    return [
        { text: `8 to 18 characters, including ${suffix}`, met: !!local && length >= 8 && length <= 18 },
        { text: 'Letters and numbers, with at most one dot and one underscore', met: /^[A-Za-z0-9._]+$/.test(local) && local.split('.').length <= 2 && local.split('_').length <= 2 },
        { text: 'No dot or underscore at the start or end', met: !!local && !/^[._]|[._]$/.test(local) }
    ];
}

/** A 14-digit ABHA number, with or without hyphens or spaces. */
export function isAbhaNumber(value: string): boolean {
    return /^\d{14}$/.test(String(value || '').replace(/[\s-]/g, ''));
}

/**
 * What the ABHA dialog says when a step fails. Main's errors arrive as
 * "Error invoking remote method 'db:x': Error: <message>"; the prefix is
 * dropped, and ABDM outages are said in words a front desk can act on.
 */
export function abhaErrorMessage(e: unknown, fallback: string): string {
    const raw = e instanceof Error ? e.message : typeof e === 'string' ? e : '';
    const message = raw.replace(/^Error invoking remote method '[^']*': (\w*Error: )?/, '').trim();
    if (!message) return fallback;
    // ABDM-1206: ABDM could not reach UIDAI's Aadhaar service.
    if (/ABDM-1206|Aadhaar Gateway is unavailable/i.test(message)) {
        return "Aadhaar's service is not answering at ABDM's end. Wait a few minutes, then send a new code and try again.";
    }
    // ABDM-1204: UIDAI did not accept the OTP (mistyped, or not the newest).
    if (/ABDM-1204|OTP validation failed/i.test(message)) {
        return "The code didn't match. Check it and try again, or press Send Code for a new one (only the newest code works).";
    }
    if (/\(HTTP 5\d\d\)/.test(message)) {
        const code = message.match(/\[(ABDM-\d+)\]/)?.[1];
        return `ABDM is not responding right now${code ? ` (${code})` : ''}. Wait a few minutes and try again.`;
    }
    return message;
}

/**
 * Health ID (ABHA) linking modal: verify an existing address, enroll with an
 * OTP code, and show a printable card. Strictly voluntary: the modal only
 * opens from the explicit Link button and every path can be closed untouched.
 * A click outside never closes it, and closing part way asks first and keeps
 * the place (see AbhaDraftService).
 */
@Component({
    selector: 'app-abha-modal',
    standalone: true,
    imports: [CommonModule, FormsModule, DialogDirective],
    styles: [`
        @media print {
            /* Print only the health ID card, never the dialog chrome. */
            .print-scope-abha {
                position: static !important;
                background: white !important;
                display: block !important;
                padding: 0 !important;
            }
            .print-scope-abha > div {
                box-shadow: none !important;
                max-width: 100% !important;
                border: none !important;
                max-height: none !important;
                overflow: visible !important;
            }
            .print-scope-abha .no-print {
                display: none !important;
            }
        }

        /* Phones: one step per screen, with controls a thumb can hit. */
        @media screen and (max-width: 767px) {
            input:not([type="checkbox"]):not([type="radio"]) { height: 3.125rem; font-size: 1.0625rem; padding-left: 0.875rem; }
            input.abha-code { height: 4rem; font-size: 1.75rem !important; letter-spacing: 0.4em; }
            input[type="checkbox"], input[type="radio"] { width: 1.25rem; height: 1.25rem; flex-shrink: 0; }
            [data-testid="abha-terms"] { max-height: none; overflow: visible; border: 0; background: transparent; padding: 0; font-size: 0.875rem; line-height: 1.6; }
            [data-testid="abha-consent"] { font-size: 0.875rem; line-height: 1.45; }
            [data-testid="abha-consent"] label { min-height: 2.75rem; gap: 0.75rem; }
            [data-testid="abha-code-via"] label { min-height: 2.75rem; }
            [data-testid="abha-suggestions"] .btn { height: 2.75rem; min-height: 2.75rem; }
            /* The desk's monospace fields read as code on a phone. */
            input.font-mono, [data-testid="abha-suggestions"] .btn, [data-testid="abha-found"] .font-mono { font-family: inherit; }
            [data-testid="abha-rules"] { font-size: 0.875rem; line-height: 1.6; }
        }
    `],
    template: `
    <div appDialog [confirmDiscard]="false" (appDialogClose)="requestClose()"
        class="fixed inset-0 z-50 flex items-center justify-center p-4 max-md:p-0 print-scope-abha" role="dialog" aria-modal="true" aria-label="Link health ID">
      <!-- No click handler: a stray click must not end a setup half way. -->
      <div class="fixed inset-0 bg-black/50 no-print" data-testid="abha-backdrop"></div>
      <div class="relative bg-white rounded-lg w-full max-w-md max-h-full overflow-y-auto shadow-lg border border-gray-200 max-md:flex max-md:h-full max-md:max-w-none max-md:flex-col max-md:overflow-hidden max-md:rounded-none max-md:border-0" data-testid="abha-panel">
        <!-- Demo mode takes over the header, so the warning costs the form no height (#262). -->
        <div *ngIf="!phone()" class="px-6 py-4 border-b flex justify-between items-center no-print" [ngClass]="demo ? 'bg-amber-100 border-amber-300' : 'bg-gray-50'">
          <div *ngIf="!demo">
            <h3 class="text-lg font-bold text-gray-800">Health ID (ABHA)</h3>
            <p class="text-xs text-gray-500">Optional. Skipping changes nothing about this visit.</p>
          </div>
          <div *ngIf="demo" role="alert" data-testid="abha-demo">
            <h3 class="text-lg font-bold text-amber-900">ABDM demo: this is not real</h3>
            <p class="text-xs font-semibold text-amber-900">No health ID is checked or created with ABDM.</p>
          </div>
          <button (click)="requestClose()" [disabled]="busy" class="text-gray-500 hover:text-gray-600 disabled:opacity-40" aria-label="Close">
            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" class="w-4 h-4"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18 18 6M6 6l12 12" /></svg>
          </button>
        </div>

        <div *ngIf="phone()" class="no-print flex shrink-0 items-center gap-1 border-b px-2 py-1.5" [ngClass]="demo ? 'bg-amber-100 border-amber-300' : 'bg-white border-gray-200'">
          <button *ngIf="canGoBack" type="button" (click)="back()" [disabled]="busy" class="flex h-11 w-11 shrink-0 items-center justify-center text-gray-900 disabled:opacity-40" aria-label="Back">
            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" class="h-5 w-5"><path stroke-linecap="round" stroke-linejoin="round" d="M15.75 19.5 8.25 12l7.5-7.5" /></svg>
          </button>
          <div class="min-w-0 flex-1" [class.pl-2]="!canGoBack">
            <div *ngIf="!demo">
              <h3 class="truncate font-display text-base font-bold text-gray-900">Health ID (ABHA)</h3>
              <p class="truncate text-xs text-gray-600">{{ patientName }}</p>
            </div>
            <div *ngIf="demo" role="alert" data-testid="abha-demo">
              <h3 class="text-base font-bold text-amber-900">ABDM demo: this is not real</h3>
              <p class="text-xs font-semibold text-amber-900">No health ID is checked or created with ABDM.</p>
            </div>
          </div>
          <button type="button" (click)="requestClose()" [disabled]="busy" class="flex h-11 w-11 shrink-0 items-center justify-center text-gray-900 disabled:opacity-40" aria-label="Close">
            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" class="h-5 w-5"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18 18 6M6 6l12 12" /></svg>
          </button>
        </div>

        <div data-abha-body class="p-6 space-y-4 max-md:min-h-0 max-md:flex-1 max-md:overflow-y-auto max-md:p-4">
          <ng-container>
          <div *ngIf="phone()" class="no-print">
            <h2 class="font-display text-2xl font-bold leading-tight text-gray-900" data-testid="abha-title">{{ screenTitle }}</h2>
            <p *ngIf="screenNote" class="mt-2 break-words text-[15px] leading-relaxed text-gray-600">{{ screenNote }}</p>
          </div>
          <div *ngIf="mockHint" class="p-3 rounded-lg border border-amber-300 bg-amber-50 text-amber-900 text-xs no-print">
            {{ mockHint }}
          </div>

          <div *ngIf="resumed" class="p-3 rounded-lg border border-blue-200 bg-blue-50 text-blue-900 text-xs flex items-center justify-between gap-2 no-print" data-testid="abha-resumed">
            <span>Carrying on from where you stopped.</span>
            <button (click)="startOver()" [disabled]="busy" class="btn btn-ghost btn-sm">Start over</button>
          </div>

          <!-- Step 1: look up an existing address -->
          <div *ngIf="step === 'lookup'">
            <label class="block text-sm font-medium text-gray-700 mb-1">Health ID address or ABHA number</label>
            <input [ngModel]="address" (ngModelChange)="onAddressInput($event)" [placeholder]="phone() ? 'name@abdm or 14 digits' : 'name@abdm, name@sbx, or 14-digit ABHA number'"
                class="w-full border p-2 rounded text-sm outline-none focus:ring-2 focus:ring-blue-500 font-mono">
            <!-- An ABHA number can be verified with either code (VRFY_ABHA_101 / 201). -->
            <fieldset *ngIf="numberEntered" class="mt-3 text-sm text-gray-700" data-testid="abha-code-via">
              <legend class="font-medium mb-1">Send the code to</legend>
              <label class="flex items-center gap-2 mb-1"><input type="radio" name="abha-code-via" value="mobile" [(ngModel)]="codeVia"> ABHA-linked mobile</label>
              <label class="flex items-center gap-2"><input type="radio" name="abha-code-via" value="aadhaar" [(ngModel)]="codeVia"> Aadhaar-linked mobile</label>
            </fieldset>
            <div *ngIf="!phone()" class="mt-3 flex gap-2">
              <button (click)="lookup()" [disabled]="busy || !address.trim()" class="btn btn-primary btn-sm flex-1">
                {{ busy ? 'Checking...' : 'Verify' }}
              </button>
              <button (click)="step = 'enroll'" class="btn btn-ghost btn-sm">New ID instead</button>
            </div>
            <div *ngIf="foundName && demo" data-testid="abha-demo-found" class="mt-4 p-3 rounded-lg border border-amber-300 bg-amber-50 text-sm">
              <p class="font-bold text-amber-900">Not checked with ABDM</p>
              <p class="text-amber-800 text-xs mt-1">The address is saved as typed. Nobody has confirmed that it belongs to {{ patientName || 'this patient' }}.</p>
              <button *ngIf="!phone()" (click)="link('')" [disabled]="busy" class="btn btn-outline btn-sm mt-3 w-full">Save address without verifying</button>
              <button *ngIf="!phone()" (click)="requestLoginOtp()" [disabled]="busy" class="btn btn-ghost btn-sm mt-2 w-full">Try the login code (demo)</button>
            </div>
            <div *ngIf="foundName && !demo" class="mt-4 p-3 rounded-lg border border-green-200 bg-green-50 text-sm">
              <p class="font-bold text-green-800">{{ foundName }}</p>
              <p class="text-green-700 text-xs mt-1">This health ID exists. Link it to {{ patientName || 'this patient' }}?</p>
              <button *ngIf="!phone()" (click)="link(foundName)" [disabled]="busy" class="btn btn-primary btn-sm mt-3 w-full">Link Health ID</button>
              <button *ngIf="!phone()" (click)="requestLoginOtp()" [disabled]="busy" class="btn btn-ghost btn-sm mt-2 w-full">
                {{ busy ? 'Sending...' : 'Verify with login code instead' }}
              </button>
            </div>
            <p *ngIf="lookupMiss" class="mt-3 text-sm text-amber-700 bg-amber-50 border border-amber-200 rounded-lg p-3">
              No health ID found with that address. Check the spelling, or create a new one.
            </p>
            <button *ngIf="!phone()" (click)="openFind()" class="btn btn-ghost btn-sm mt-2 w-full" data-testid="abha-find-open">Forgot it? Find by mobile number</button>
            <div *ngIf="phone()" class="mt-6 border-t border-gray-200">
              <button type="button" (click)="openFind()" class="flex !min-h-[4.5rem] w-full items-center gap-3 border-b border-gray-200 text-left" data-testid="abha-find-open">
                <span class="min-w-0 flex-1">
                  <span class="block text-base font-semibold text-gray-900">Find by mobile number</span>
                  <span class="block text-sm text-gray-600">For a patient who has an ABHA but forgot it</span>
                </span>
                <span aria-hidden="true" class="text-xl text-gray-500">&rsaquo;</span>
              </button>
              <button type="button" (click)="step = 'enroll'" class="flex !min-h-[4.5rem] w-full items-center gap-3 border-b border-gray-200 text-left" data-testid="abha-create-open">
                <span class="min-w-0 flex-1">
                  <span class="block text-base font-semibold text-gray-900">Create a new ABHA</span>
                  <span class="block text-sm text-gray-600">With the patient's Aadhaar and a code on their mobile</span>
                </span>
                <span aria-hidden="true" class="text-xl text-gray-500">&rsaquo;</span>
              </button>
            </div>
          </div>

          <!-- Find a forgotten ABHA by mobile: every match is listed, staff choose (VRFY_ABHA_302). -->
          <div *ngIf="step === 'find'">
            <label class="block text-sm font-medium text-gray-700 mb-1">ABHA-linked mobile number</label>
            <input [ngModel]="findMobile" (ngModelChange)="onFindMobileInput($event)" placeholder="10-digit mobile number" maxlength="14"
                inputmode="numeric" data-testid="abha-find-mobile" class="w-full border p-2 rounded text-sm outline-none focus:ring-2 focus:ring-blue-500 font-mono">
            <div *ngIf="!phone()" class="mt-3 flex gap-2">
              <button (click)="findByMobile()" [disabled]="busy || !findMobile.trim()" class="btn btn-primary btn-sm flex-1">
                {{ busy && !found.length ? 'Searching...' : 'Search' }}
              </button>
              <button (click)="step = 'lookup'" class="btn btn-ghost btn-sm">Back</button>
            </div>
            <fieldset *ngIf="found.length" class="mt-4 space-y-2" data-testid="abha-found">
              <legend class="text-sm font-medium text-gray-700 mb-1">{{ phone() ? found.length + ' found. ' : '' }}Choose the patient's ABHA</legend>
              <label *ngFor="let account of found" class="flex items-start gap-2 p-3 rounded-lg border cursor-pointer text-sm"
                  [ngClass]="foundChoice === account.index ? 'border-blue-500 bg-blue-50' : 'border-gray-200'">
                <input type="radio" name="abha-found" [value]="account.index" [(ngModel)]="foundChoice" class="mt-1">
                <span>
                  <span class="block font-medium text-gray-900">{{ account.name }}</span>
                  <span class="block font-mono text-xs text-gray-500">{{ account.abhaNumber }} {{ account.abhaAddress }}</span>
                </span>
              </label>
              <button *ngIf="foundChoice !== null && !phone()" (click)="requestFoundOtp()" [disabled]="busy" class="btn btn-primary btn-sm w-full">
                {{ busy ? 'Sending...' : 'Send OTP' }}
              </button>
            </fieldset>
            <div *ngIf="findMiss" class="mt-3 text-sm text-amber-700 bg-amber-50 border border-amber-200 rounded-lg p-3">
              <p>{{ notFoundByMobile }}</p>
              <button (click)="step = 'enroll'" class="btn btn-ghost btn-sm mt-2">Create a new ABHA</button>
            </div>
          </div>

          <!-- Step 2: enrollment details -->
          <div *ngIf="step === 'enroll'">
            <ng-container *ngIf="!phone() || screen === 'consent'">
            <!-- ABHA consent (CRT_ABHA_102): shown word for word; nothing is sent until every box is in. -->
            <!-- Only the long terms text scrolls; every box to tick stays in view (#262). -->
            <div class="border rounded p-3 mb-2 bg-gray-50 text-xs text-gray-700 max-h-40 overflow-y-auto" data-testid="abha-terms">
              <p class="font-semibold text-gray-900 mb-1">{{ termsTitle }}</p>
              <p class="whitespace-pre-line">{{ termsText }}</p>
            </div>
            <div class="mb-3 text-xs text-gray-700" data-testid="abha-consent">
              <label class="flex items-start gap-2 mb-3 font-medium text-gray-900">
                <input type="checkbox" [(ngModel)]="consentTerms" class="mt-0.5"> <span>I agree</span>
              </label>
              <p class="font-semibold text-gray-900 mb-1">I hereby declare that:</p>
              <label *ngFor="let d of declarations; let i = index" class="flex items-start gap-2 mb-2">
                <input type="checkbox" [(ngModel)]="consentDeclarations[i]" [disabled]="!d.required" class="mt-0.5">
                <span [class.text-gray-400]="!d.required">{{ d.text }}<em *ngIf="!d.required"> (not offered here: creation with Aadhaar only)</em></span>
              </label>
              <label class="flex items-start gap-2 mb-2 ml-4">
                <input type="checkbox" [(ngModel)]="consentWorker" class="mt-0.5"> <span>{{ workerConfirmation }}</span>
              </label>
              <label class="flex items-start gap-2 ml-4">
                <input type="checkbox" [(ngModel)]="consentBeneficiary" class="mt-0.5"> <span>{{ beneficiaryConfirmation }}</span>
              </label>
            </div>
            </ng-container>
            <ng-container *ngIf="!phone() || screen === 'identity'">
            <label class="block text-sm font-medium text-gray-700 mb-1">Aadhaar number</label>
            <input [(ngModel)]="identifier" placeholder="12-digit Aadhaar number"
                inputmode="numeric" class="w-full border p-2 rounded text-sm outline-none focus:ring-2 focus:ring-blue-500 font-mono">
            <p *ngIf="phone()" class="mt-1 text-xs text-gray-500">Not stored by NalamDesk.</p>
            <label class="block text-sm font-medium text-gray-700 mb-1 mt-3">Mobile number <span class="text-red-600">*</span></label>
            <input [(ngModel)]="mobile" placeholder="10-digit mobile number" maxlength="14" data-testid="abha-mobile"
                inputmode="numeric" class="w-full border p-2 rounded text-sm outline-none focus:ring-2 focus:ring-blue-500 font-mono">
            <p class="text-xs text-gray-500 mt-1">ABDM needs it to create the ABHA. Use the mobile linked to the patient's Aadhaar.</p>
            <p *ngIf="enrolMissing && !phone()" class="text-xs text-amber-700 mt-2" data-testid="abha-missing">{{ enrolMissing }}</p>
            <div *ngIf="!phone()" class="mt-3 flex gap-2">
              <button (click)="requestOtp()" [disabled]="busy || !!enrolMissing" class="btn btn-primary btn-sm flex-1">
                {{ busy ? 'Sending...' : 'Send Code' }}
              </button>
              <button (click)="step = 'lookup'" class="btn btn-ghost btn-sm">Back</button>
            </div>
            </ng-container>
          </div>

          <!-- Step 3: OTP code -->
          <div *ngIf="step === 'otp'">
            <label class="block text-sm font-medium text-gray-700 mb-1">{{ phone() ? 'Code' : '6-digit code' }}</label>
            <input [(ngModel)]="otp" maxlength="6" inputmode="numeric" placeholder="Enter the code sent to the patient"
                class="abha-code w-full border p-2 rounded text-sm outline-none focus:ring-2 focus:ring-blue-500 font-mono tracking-widest text-center text-lg">
            <div *ngIf="!phone()" class="mt-3 flex gap-2">
              <button (click)="confirmOtp()" [disabled]="busy || otp.trim().length !== 6" class="btn btn-primary btn-sm flex-1">
                {{ busy ? 'Verifying...' : (otpMode === 'enroll' ? 'Verify & Create ID' : 'Verify & Continue') }}
              </button>
              <button (click)="step = otpMode === 'login' ? 'lookup' : otpMode === 'found' ? 'find' : 'enroll'" class="btn btn-ghost btn-sm">Back</button>
            </div>
          </div>

          <!-- After creation: the patient's own mobile, when it is not the Aadhaar one (CRT_ABHA_109). -->
          <div *ngIf="step === 'contact'">
            <p *ngIf="!phone()" class="text-sm text-gray-700 mb-3">The ABHA is created. This mobile number is not on it yet: verify it so the patient gets ABHA messages there.</p>
            <label class="block text-sm font-medium text-gray-700 mb-1">Mobile number</label>
            <input [ngModel]="contactValue" (ngModelChange)="onContactInput($event)" maxlength="14" inputmode="numeric" data-testid="abha-contact"
                class="w-full border p-2 rounded text-sm outline-none focus:ring-2 focus:ring-blue-500 font-mono">
            <input *ngIf="contactTxn" [(ngModel)]="contactOtp" maxlength="6" inputmode="numeric" placeholder="6-digit code"
                aria-label="Mobile verification code" data-testid="abha-contact-otp"
                class="abha-code w-full border p-2 rounded text-sm outline-none focus:ring-2 focus:ring-blue-500 font-mono tracking-widest text-center text-lg mt-3">
            <div *ngIf="!phone()" class="mt-3 flex gap-2">
              <button *ngIf="!contactTxn" (click)="sendContactOtp('mobile')" [disabled]="busy || !contactValue.trim()" class="btn btn-primary btn-sm flex-1">
                {{ busy ? 'Sending...' : 'Send Code' }}
              </button>
              <button *ngIf="contactTxn" (click)="verifyContact('mobile')" [disabled]="busy || contactOtp.trim().length !== 6" class="btn btn-primary btn-sm flex-1">
                {{ busy ? 'Verifying...' : 'Verify Mobile' }}
              </button>
              <button (click)="openAddressStep()" [disabled]="busy" class="btn btn-ghost btn-sm">Skip</button>
            </div>
          </div>

          <!-- After creation: choose the ABHA address (CRT_ABHA_112). -->
          <div *ngIf="step === 'address' && enrolled">
            <p *ngIf="enrolled.abhaAddress && !phone()" class="text-sm text-gray-700 mb-3">
              Current address: <span class="font-mono text-blue-700">{{ enrolled.abhaAddress }}</span>
            </p>
            <div *ngIf="suggestions.length" class="mb-3" data-testid="abha-suggestions">
              <p class="text-sm font-medium text-gray-700 mb-1">Suggestions</p>
              <div class="flex flex-wrap gap-2">
                <button *ngFor="let name of suggestions" (click)="onAddressChoice(name)" type="button" class="btn btn-sm font-mono"
                    [ngClass]="newAddress === name ? 'btn-primary' : 'btn-outline'">{{ name }}</button>
              </div>
            </div>
            <label class="block text-sm font-medium text-gray-700 mb-1">Or type an address</label>
            <div class="flex items-center gap-2">
              <input [ngModel]="newAddress" (ngModelChange)="onAddressChoice($event)" autocapitalize="off" spellcheck="false" data-testid="abha-new-address"
                  class="w-full border p-2 rounded text-sm outline-none focus:ring-2 focus:ring-blue-500 font-mono">
              <span class="text-sm font-mono text-gray-500">{{ addressSuffix }}</span>
            </div>
            <ul class="mt-2 text-xs" data-testid="abha-rules">
              <li *ngFor="let rule of addressRules" [ngClass]="rule.met ? 'text-green-700' : newAddress ? 'text-red-700' : 'text-gray-500'">
                {{ rule.met ? '✓' : '•' }} {{ rule.text }}
              </li>
            </ul>
            <div *ngIf="addressTaken" class="mt-3 text-sm text-amber-700 bg-amber-50 border border-amber-200 rounded-lg p-3" data-testid="abha-taken">
              ABHA address already exists. Type or pick a different one{{ enrolled.abhaAddress ? ', or keep the current address' : '' }}.
            </div>
            <div *ngIf="!phone()" class="mt-3 flex gap-2">
              <button (click)="useNewAddress()" [disabled]="busy || !addressValid" class="btn btn-primary btn-sm flex-1">
                {{ busy ? 'Saving...' : 'Use this address' }}
              </button>
              <button *ngIf="enrolled.abhaAddress" (click)="keepAddress()" [disabled]="busy" class="btn btn-ghost btn-sm">Keep current address</button>
            </div>
          </div>

          <!-- Step 4: printable card -->
          <div *ngIf="step === 'card' && card && phone()">
            <ng-container *ngIf="screen === 'card'">
              <div class="rounded-lg border border-gray-300 p-4">
                <p *ngIf="demo" class="mb-2 text-xs font-bold uppercase tracking-widest text-amber-700">Demo card, not a real ABHA</p>
                <p class="font-display text-xl font-bold text-gray-900">{{ card.name || patientName }}</p>
                <p *ngIf="card.dateOfBirth || card.gender" class="text-sm text-gray-600">
                  {{ card.dateOfBirth || '' }}{{ card.dateOfBirth && card.gender ? ', ' : '' }}{{ card.gender || '' }}
                </p>
                <ng-container *ngIf="card.abhaNumber">
                  <p class="mt-3 text-sm text-gray-600">ABHA number</p>
                  <p class="font-display text-xl font-bold text-gray-900" data-testid="abha-number">{{ card.abhaNumber }}</p>
                </ng-container>
                <p class="mt-3 text-sm text-gray-600">ABHA address</p>
                <p class="break-all text-lg font-semibold text-gray-900">{{ card.abhaAddress }}</p>
                <img *ngIf="card.imageBase64" [src]="'data:' + (card.mimeType || 'image/png') + ';base64,' + card.imageBase64"
                     alt="Health ID card" class="mx-auto mt-4 max-h-48 rounded border border-gray-200">
              </div>
              <div *ngIf="!demo" class="no-print mt-3 grid grid-cols-2 gap-2">
                <button type="button" (click)="downloadCard()" class="btn btn-outline h-11 min-h-11 border-gray-300">Save PDF</button>
                <button type="button" (click)="printCard()" class="btn btn-outline h-11 min-h-11 border-gray-300">Print card</button>
              </div>
              <div *ngIf="enrolled" class="no-print mt-5 border-t border-gray-200" data-testid="abha-email">
                <p *ngIf="emailVerified" class="mt-3 rounded-lg border border-green-200 bg-green-50 p-3 text-sm text-green-700">Email verified: {{ emailVerified }}</p>
                <button *ngIf="!emailVerified" type="button" (click)="openEmail()" class="flex !min-h-[4.5rem] w-full items-center gap-3 border-b border-gray-200 text-left">
                  <span class="min-w-0 flex-1">
                    <span class="block text-base font-semibold text-gray-900">Verify an email</span>
                    <span class="block text-sm text-gray-600">Optional</span>
                  </span>
                  <span aria-hidden="true" class="text-xl text-gray-500">&rsaquo;</span>
                </button>
              </div>
            </ng-container>
            <div *ngIf="screen === 'email'">
              <label class="block text-sm font-medium text-gray-700 mb-1">Email</label>
              <input [ngModel]="contactValue" (ngModelChange)="onContactInput($event)" type="email" placeholder="patient@example.com"
                  class="w-full border p-2 rounded outline-none focus:ring-2 focus:ring-blue-500">
              <input *ngIf="contactTxn" [(ngModel)]="contactOtp" maxlength="6" inputmode="numeric" placeholder="6-digit code" aria-label="Email verification code"
                  class="abha-code mt-3 w-full border p-2 rounded text-center font-mono outline-none focus:ring-2 focus:ring-blue-500">
            </div>
          </div>

          <div *ngIf="step === 'card' && card && !phone()">
            <div class="rounded-lg border border-gray-200 bg-gray-50 p-5 text-center">
              <p class="text-xs font-bold uppercase tracking-widest" [ngClass]="demo ? 'text-amber-700' : 'text-gray-500'">{{ demo ? 'Demo card, not a real ABHA' : 'Health ID Card' }}</p>
              <p class="text-xl font-bold text-gray-900 mt-2">{{ card.name || patientName }}</p>
              <p *ngIf="card.abhaNumber" class="font-mono text-gray-900 mt-1" data-testid="abha-number">{{ card.abhaNumber }}</p>
              <p class="font-mono text-blue-700 mt-1">{{ card.abhaAddress }}</p>
              <p *ngIf="card.dateOfBirth || card.gender" class="text-xs text-gray-500 mt-2">
                {{ card.dateOfBirth || '' }}{{ card.dateOfBirth && card.gender ? ' • ' : '' }}{{ card.gender || '' }}
              </p>
              <img *ngIf="card.imageBase64" [src]="'data:' + (card.mimeType || 'image/png') + ';base64,' + card.imageBase64"
                   alt="Health ID card" class="mx-auto mt-4 max-h-48 rounded border border-gray-200">
            </div>
            <p *ngIf="demo" class="mt-3 text-xs text-amber-800 no-print">This ID is made up. It is not saved to the patient's chart.</p>
            <div class="mt-4 flex gap-2 no-print">
              <button *ngIf="!linkedDone && !demo" (click)="link(card.name)" [disabled]="busy" class="btn btn-primary btn-sm flex-1">Link to Patient</button>
              <button *ngIf="!demo" (click)="printCard()" class="btn btn-outline btn-sm flex-1">Print Card</button>
              <button *ngIf="!demo" (click)="downloadCard()" class="btn btn-outline btn-sm flex-1">Save PDF</button>
              <button (click)="requestClose()" [disabled]="busy" class="btn btn-ghost btn-sm">Done</button>
            </div>
            <!-- Email on the new ABHA; optional. -->
            <div *ngIf="enrolled" class="mt-4 border-t pt-3 no-print" data-testid="abha-email">
              <p *ngIf="emailVerified" class="text-sm text-green-700 bg-green-50 border border-green-200 rounded-lg p-3">Email verified: {{ emailVerified }}</p>
              <button *ngIf="!emailVerified && !emailOpen" (click)="openEmail()" class="btn btn-ghost btn-sm w-full">Verify an email (optional)</button>
              <div *ngIf="!emailVerified && emailOpen">
                <label class="block text-sm font-medium text-gray-700 mb-1">Email</label>
                <input [ngModel]="contactValue" (ngModelChange)="onContactInput($event)" type="email" placeholder="patient@example.com"
                    class="w-full border p-2 rounded text-sm outline-none focus:ring-2 focus:ring-blue-500">
                <input *ngIf="contactTxn" [(ngModel)]="contactOtp" maxlength="6" inputmode="numeric" placeholder="6-digit code" aria-label="Email verification code"
                    class="w-full border p-2 rounded text-sm outline-none focus:ring-2 focus:ring-blue-500 font-mono tracking-widest text-center text-lg mt-3">
                <button *ngIf="!contactTxn" (click)="sendContactOtp('email')" [disabled]="busy || !contactValue.trim()" class="btn btn-outline btn-sm mt-3 w-full">
                  {{ busy ? 'Sending...' : 'Send Code' }}
                </button>
                <button *ngIf="contactTxn" (click)="verifyContact('email')" [disabled]="busy || contactOtp.trim().length !== 6" class="btn btn-primary btn-sm mt-3 w-full">
                  {{ busy ? 'Verifying...' : 'Verify Email' }}
                </button>
              </div>
            </div>
          </div>

          <p *ngIf="error && !phone()" class="p-2 bg-red-100 text-red-700 rounded text-sm no-print">{{ error }}</p>
          </ng-container>
        </div>

        <!-- Phones: the step's main action stays at the bottom of the screen. -->
        <div *ngIf="phone()" class="no-print shrink-0 border-t border-gray-200 bg-white px-4 pt-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))]" data-testid="abha-footer">
          <p *ngIf="error" role="alert" class="mb-3 rounded bg-red-100 p-2 text-sm text-red-700">{{ error }}</p>
          <ng-container [ngSwitch]="screen">
            <ng-container *ngSwitchCase="'lookup'">
              <button *ngIf="!foundName" type="button" (click)="lookup()" [disabled]="busy || !address.trim()" class="btn btn-primary h-12 w-full text-base">{{ busy ? 'Checking...' : 'Verify' }}</button>
              <ng-container *ngIf="foundName && !demo">
                <button type="button" (click)="link(foundName)" [disabled]="busy" class="btn btn-primary h-12 w-full text-base">Link Health ID</button>
                <button type="button" (click)="requestLoginOtp()" [disabled]="busy" class="btn btn-ghost mt-1 h-11 min-h-11 w-full text-[#1868db]">{{ busy ? 'Sending...' : 'Verify with login code instead' }}</button>
              </ng-container>
              <ng-container *ngIf="foundName && demo">
                <button type="button" (click)="link('')" [disabled]="busy" class="btn btn-primary h-12 w-full text-base">Save address without verifying</button>
                <button type="button" (click)="requestLoginOtp()" [disabled]="busy" class="btn btn-ghost mt-1 h-11 min-h-11 w-full text-[#1868db]">Try the login code (demo)</button>
              </ng-container>
            </ng-container>

            <ng-container *ngSwitchCase="'find'">
              <button *ngIf="!found.length" type="button" (click)="findByMobile()" [disabled]="busy || !findMobile.trim()" class="btn btn-primary h-12 w-full text-base">{{ busy ? 'Searching...' : 'Search' }}</button>
              <button *ngIf="found.length" type="button" (click)="requestFoundOtp()" [disabled]="busy || foundChoice === null" class="btn btn-primary h-12 w-full text-base">{{ busy ? 'Sending...' : 'Send Code' }}</button>
            </ng-container>

            <ng-container *ngSwitchCase="'consent'">
              <p *ngIf="!consentComplete" class="mb-2 text-sm text-gray-600" data-testid="abha-missing">Tick all {{ requiredTicks }} boxes to continue</p>
              <button type="button" (click)="consentRead = true" [disabled]="!consentComplete" class="btn btn-primary h-12 w-full text-base">Continue</button>
            </ng-container>

            <ng-container *ngSwitchCase="'identity'">
              <p *ngIf="enrolMissing" class="mb-2 text-sm text-gray-600" data-testid="abha-missing">{{ enrolMissing }}</p>
              <button type="button" (click)="requestOtp()" [disabled]="busy || !!enrolMissing" class="btn btn-primary h-12 w-full text-base">{{ busy ? 'Sending...' : 'Send Code' }}</button>
            </ng-container>

            <ng-container *ngSwitchCase="'otp'">
              <button type="button" (click)="confirmOtp()" [disabled]="busy || otp.trim().length !== 6" class="btn btn-primary h-12 w-full text-base">{{ busy ? 'Verifying...' : (otpMode === 'enroll' ? 'Verify & Create ID' : 'Verify & Continue') }}</button>
              <ng-container *ngIf="resendPossible">
                <p *ngIf="resends >= resendMax" class="mt-2 text-center text-sm text-gray-600" data-testid="abha-resend-over">Maximum OTP resend attempts reached. Please try again after 30 mins.</p>
                <button *ngIf="resends < resendMax" type="button" (click)="resend()" [disabled]="busy || resendWait > 0" class="btn btn-ghost mt-1 h-11 min-h-11 w-full text-[#1868db] disabled:!bg-transparent disabled:!text-gray-500" data-testid="abha-resend">
                  {{ resendWait > 0 ? 'Send a new code in ' + resendWait + 's' : 'Send a new code' }}
                </button>
              </ng-container>
            </ng-container>

            <ng-container *ngSwitchCase="'contact'">
              <button *ngIf="!contactTxn" type="button" (click)="sendContactOtp('mobile')" [disabled]="busy || !contactValue.trim()" class="btn btn-primary h-12 w-full text-base">{{ busy ? 'Sending...' : 'Send Code' }}</button>
              <button *ngIf="contactTxn" type="button" (click)="verifyContact('mobile')" [disabled]="busy || contactOtp.trim().length !== 6" class="btn btn-primary h-12 w-full text-base">{{ busy ? 'Verifying...' : 'Verify Mobile' }}</button>
              <button type="button" (click)="openAddressStep()" [disabled]="busy" class="btn btn-ghost mt-1 h-11 min-h-11 w-full text-[#1868db]">Skip</button>
            </ng-container>

            <ng-container *ngSwitchCase="'address'">
              <button type="button" (click)="useNewAddress()" [disabled]="busy || !addressValid" class="btn btn-primary h-12 w-full text-base">{{ busy ? 'Saving...' : 'Use this address' }}</button>
              <button *ngIf="enrolled?.abhaAddress" type="button" (click)="keepAddress()" [disabled]="busy" class="btn btn-ghost mt-1 h-11 min-h-11 w-full text-[#1868db]">Keep current address</button>
            </ng-container>

            <ng-container *ngSwitchCase="'card'">
              <button *ngIf="!linkedDone && !demo" type="button" (click)="link(card?.name || '')" [disabled]="busy" class="btn btn-primary h-12 w-full text-base">
                <span class="truncate">Link to {{ patientName || 'patient' }}</span>
              </button>
              <button *ngIf="linkedDone || demo" type="button" (click)="requestClose()" [disabled]="busy" class="btn btn-primary h-12 w-full text-base">Done</button>
            </ng-container>

            <ng-container *ngSwitchCase="'email'">
              <button *ngIf="!contactTxn" type="button" (click)="sendContactOtp('email')" [disabled]="busy || !contactValue.trim()" class="btn btn-primary h-12 w-full text-base">{{ busy ? 'Sending...' : 'Send Code' }}</button>
              <button *ngIf="contactTxn" type="button" (click)="verifyContact('email')" [disabled]="busy || contactOtp.trim().length !== 6" class="btn btn-primary h-12 w-full text-base">{{ busy ? 'Verifying...' : 'Verify Email' }}</button>
              <button type="button" (click)="back()" [disabled]="busy" class="btn btn-ghost mt-1 h-11 min-h-11 w-full text-[#1868db]">Skip</button>
            </ng-container>
          </ng-container>
        </div>
      </div>
    </div>
  `
})
export class AbhaModalComponent implements OnInit, OnDestroy, AfterViewChecked {
    @Input() patientId: number | null = null;
    @Input() patientName = '';
    /** The logged-in desk user, named in the healthcare worker's confirmation. */
    @Input() workerName = '';
    @Output() close = new EventEmitter<void>();
    @Output() linked = new EventEmitter<{ abhaAddress: string; abhaName: string }>();

    readonly phone = isPhone;
    readonly resendMax = ABHA_RESEND_MAX;
    /** Phones show the consent first, then Aadhaar and mobile on their own screen. */
    consentRead = false;
    resends = 0;
    resendWait = 0;
    private resendTimer?: ReturnType<typeof setInterval>;
    private shownScreen: AbhaScreen = 'lookup';
    step: AbhaStep = 'lookup';
    busy = false;
    error = '';
    /** ABDM is not being used: the mock gateway answers, and nothing it says is real. */
    demo = false;
    mockHint = '';
    address = '';
    verifiedAddress = '';
    foundName = '';
    lookupMiss = false;
    identifier = '';
    mobile = '';
    readonly termsTitle = ABHA_TERMS_TITLE;
    readonly termsText = ABHA_TERMS_TEXT;
    readonly declarations = ABHA_DECLARATIONS;
    consentTerms = false;
    consentDeclarations: boolean[] = ABHA_DECLARATIONS.map(() => false);
    consentWorker = false;
    consentBeneficiary = false;
    txnId = '';
    otp = '';
    otpMode: OtpMode = 'enroll';
    codeVia: 'mobile' | 'aadhaar' = 'mobile';
    linkedDone = false;
    /** ABHA number ABDM returned with the last verified code, saved on link. */
    private verifiedNumber: { abhaAddress: string; abhaNumber: string } | null = null;
    readonly notFoundByMobile = NOT_FOUND_BY_MOBILE;
    findMobile = '';
    found: { index: number; name: string; abhaNumber: string; abhaAddress: string }[] = [];
    foundChoice: number | null = null;
    findMiss = false;
    private findTxn = '';
    /** The ABHA just created: set only on a live enrolment, which allows the steps after it. */
    enrolled: { abhaAddress: string; name: string; txnId: string } | null = null;
    contactValue = '';
    contactOtp = '';
    contactTxn = '';
    emailOpen = false;
    emailVerified = '';
    suggestions: string[] = [];
    newAddress = '';
    addressTaken = false;
    card: { abhaNumber?: string; abhaAddress: string; name: string; gender?: string; dateOfBirth?: string; imageBase64?: string; mimeType?: string } | null = null;

    /** Set when this dialog opened on a setup that was closed part way. */
    resumed = false;
    private draftPatientId: number | null = null;
    private draftSession = 0;
    private closing = false;
    private destroyed = false;

    constructor(
        private dataService: DataService,
        private drafts: AbhaDraftService,
        private dialogs: DialogService
    ) { }

    get screen(): AbhaScreen {
        if (this.step === 'enroll') return this.consentRead && this.consentComplete ? 'identity' : 'consent';
        if (this.step === 'card' && this.emailOpen && !this.emailVerified) return 'email';
        return this.step;
    }

    get screenTitle(): string {
        switch (this.screen) {
            case 'lookup': return 'Link a health ID';
            case 'find': return 'Find by mobile number';
            case 'consent': return 'Read this with the patient';
            case 'identity': return 'Aadhaar and mobile';
            case 'otp': return 'Enter the 6-digit code';
            case 'contact': return "Verify the patient's mobile";
            case 'address': return 'Choose an ABHA address';
            case 'card': return this.demo ? 'Demo card' : this.enrolled ? 'ABHA created' : 'Health ID verified';
            case 'email': return 'Verify an email';
        }
    }

    get screenNote(): string {
        switch (this.screen) {
            case 'lookup': return 'Optional. Skipping changes nothing about this visit.';
            case 'otp': {
                const aadhaar = this.otpMode === 'enroll' || (this.otpMode === 'login' && this.numberEntered && this.codeVia === 'aadhaar');
                return `Sent to the patient's ${aadhaar ? 'Aadhaar' : 'ABHA'}-linked mobile. Only the newest code works.`;
            }
            case 'contact': return 'The ABHA is created. This number is not on it yet. Verify it so the patient gets ABHA messages there.';
            case 'address': return `Easier to remember than the number.${this.enrolled?.abhaAddress ? ` Current: ${this.enrolled.abhaAddress}` : ''}`;
            case 'card': return this.linkedDone ? "Linked to the patient's chart." : this.demo ? "This ID is made up. It is not saved to the patient's chart." : "Not on the patient's chart until you link it.";
            case 'email': return 'Optional. The patient gets ABHA messages there too.';
            default: return '';
        }
    }

    get canGoBack(): boolean {
        return ['find', 'consent', 'identity', 'otp', 'email'].includes(this.screen);
    }

    /** The phone header's Back: one screen, never past the point where an ID was created. */
    back(): void {
        if (this.busy) return;
        this.error = '';
        switch (this.screen) {
            case 'find':
            case 'consent': this.step = 'lookup'; break;
            case 'identity': this.consentRead = false; break;
            case 'otp': this.step = this.otpMode === 'login' ? 'lookup' : this.otpMode === 'found' ? 'find' : 'enroll'; break;
            case 'email': this.emailOpen = false; break;
        }
    }

    /** How many boxes the consent needs: "I agree", the required declarations and both confirmations. */
    get requiredTicks(): number {
        return 3 + ABHA_DECLARATIONS.filter((d) => d.required).length;
    }

    /** A new code needs what the first one was asked with; a resumed enrolment no longer has the Aadhaar number. */
    get resendPossible(): boolean {
        if (this.otpMode === 'enroll') return !this.enrolMissing;
        if (this.otpMode === 'login') return !!this.verifiedAddress;
        return this.foundChoice !== null;
    }

    async resend(): Promise<void> {
        if (this.busy || this.resendWait > 0 || this.resends >= ABHA_RESEND_MAX || !this.resendPossible) return;
        if (this.otpMode === 'enroll') await this.requestOtp();
        else if (this.otpMode === 'login') await this.requestLoginOtp();
        else await this.requestFoundOtp();
        if (!this.error) this.resends++;
    }

    private startResendWait(): void {
        clearInterval(this.resendTimer);
        this.resendWait = ABHA_RESEND_WAIT_S;
        this.resendTimer = setInterval(() => {
            if (--this.resendWait <= 0) clearInterval(this.resendTimer);
        }, 1000);
    }

    /** A new screen starts at its top, not where the last one was scrolled to. */
    ngAfterViewChecked(): void {
        if (this.screen === this.shownScreen) return;
        this.shownScreen = this.screen;
        const body = typeof document !== 'undefined' ? document.querySelector('[data-abha-body]') : null;
        if (body) body.scrollTop = 0;
    }

    /** True once stopping would lose something ABDM has already been asked to do. */
    get inProgress(): boolean {
        if (this.linkedDone) return false;
        if (this.step === 'otp' || this.step === 'contact' || this.step === 'address') return true;
        // A demo card can never be linked, so nothing is left to do on it.
        return this.step === 'card' && !this.demo;
    }

    /** The X, Done and Escape. Asks first when something would be left unfinished. */
    async requestClose(): Promise<void> {
        // A request in flight finishes (or times out) before the dialog can go.
        if (this.busy || this.closing) return;
        const typed = this.step === 'enroll' && !!(this.identifier || this.mobile || this.consentTerms);
        if (this.inProgress || typed) {
            this.closing = true;
            const who = this.patientName || 'this patient';
            const sure = await this.dialogs.open({
                title: typed ? 'Discard what you typed?' : 'Close health ID setup?',
                message: typed
                    ? 'The form starts empty next time. Aadhaar numbers are never kept.'
                    : `${this.step === 'card' || this.enrolled ? `The health ID is not linked to ${who} yet. ` : ''}Open it again within 30 minutes to carry on. Signing out or closing the app loses your place.`,
                type: 'confirm',
                confirmText: typed ? 'Discard' : 'Close setup',
                cancelText: 'Keep going'
            });
            this.closing = false;
            if (!sure) return;
        }
        this.close.emit();
    }

    startOver(): void {
        this.drafts.clear(this.draftPatientId, this.workerName);
        Object.assign(this, {
            step: 'lookup', consentRead: false, resends: 0, resendWait: 0, address: '', verifiedAddress: '', foundName: '', lookupMiss: false, codeVia: 'mobile',
            mobile: '', findMobile: '', found: [], foundChoice: null, findTxn: '', findMiss: false, txnId: '', otp: '',
            verifiedNumber: null, enrolled: null, contactValue: '', contactOtp: '', contactTxn: '', emailOpen: false,
            emailVerified: '', suggestions: [], newAddress: '', addressTaken: false, card: null, error: '', resumed: false
        });
    }

    ngOnDestroy(): void {
        clearInterval(this.resendTimer);
        this.destroyed = true;
        finishPrint();
        this.keepDraft();
    }

    private keepDraft(): void {
        if (!this.inProgress) {
            this.drafts.clear(this.draftPatientId, this.workerName);
            return;
        }
        this.drafts.save(this.draftPatientId, this.workerName,
            Object.fromEntries(DRAFT_FIELDS.map((field) => [field, (this as any)[field]])), this.draftSession);
    }

    private restoreDraft(): void {
        this.draftPatientId = this.patientId;
        this.draftSession = this.drafts.session;
        const draft = this.drafts.get<object>(this.patientId, this.workerName);
        if (!draft) return;
        Object.assign(this, draft);
        this.resumed = true;
    }

    /** Demo mode is announced before the desk types anything, not after an answer. */
    async ngOnInit(): Promise<void> {
        this.restoreDraft();
        try {
            const config = await this.dataService.invoke<any>('abdmGetConfig');
            if (config?.mock) this.demo = true;
        } catch {
            // Every mock answer says so too (noteMock).
        }
    }

    get workerConfirmation(): string {
        return abhaWorkerConfirmation(this.workerName);
    }

    get beneficiaryConfirmation(): string {
        return abhaBeneficiaryConfirmation(this.patientName);
    }

    get consentComplete(): boolean {
        return this.consentTerms && this.consentWorker && this.consentBeneficiary
            && ABHA_DECLARATIONS.every((d, i) => !!this.consentDeclarations[i] === d.required);
    }

    get numberEntered(): boolean {
        return isAbhaNumber(this.address);
    }

    async lookup(): Promise<void> {
        if (this.busy || !this.address.trim()) return;
        this.busy = true;
        this.error = '';
        this.lookupMiss = false;
        this.foundName = '';
        this.verifiedAddress = '';
        try {
            // ABDM's address search takes addresses only; an ABHA number is
            // verified by a login code to the ABHA's mobile instead.
            if (isAbhaNumber(this.address)) {
                this.verifiedAddress = this.address.trim();
                this.busy = false;
                await this.requestLoginOtp();
                return;
            }
            const result = await this.dataService.invoke<any>('abdmAbhaLookup', { abhaAddress: this.address.trim() });
            if (result?.exists) {
                this.foundName = result.name || '';
                this.verifiedAddress = this.address.trim();
                this.noteMock(result);
            } else {
                this.lookupMiss = true;
            }
        } catch (e) {
            this.error = abhaErrorMessage(e, 'Verification failed.');
        } finally {
            this.busy = false;
        }
    }

    onAddressInput(next: string): void {
        this.address = next;
        // Any edit after verification voids it: the Link button must never
        // persist an address that was not the one just verified.
        if (next.trim() !== this.verifiedAddress) {
            this.verifiedAddress = '';
            this.foundName = '';
            this.lookupMiss = false;
        }
    }

    /** What still stops Send Code, in words; empty when the request can go. */
    get enrolMissing(): string {
        if (!this.consentComplete) return 'Tick "I agree", the required declarations and both confirmations above.';
        if (this.identifier.replace(/\D/g, '').length !== 12) return 'Enter the 12-digit Aadhaar number.';
        if (this.mobile.replace(/\D/g, '').slice(-10).length !== 10) return 'Enter a 10-digit mobile number.';
        return '';
    }

    async requestOtp(): Promise<void> {
        if (this.busy || this.enrolMissing) return;
        this.busy = true;
        this.error = '';
        try {
            const result = await this.dataService.invoke<any>('abdmAbhaRequestOtp', {
                via: 'aadhaar',
                identifier: this.identifier.trim(),
                mobile: this.mobile.trim(),
                patientId: this.patientId,
                consent: {
                    termsAgreed: this.consentTerms,
                    declarations: ABHA_DECLARATIONS.map((_, i) => !!this.consentDeclarations[i]),
                    workerConfirmed: this.consentWorker,
                    beneficiaryConfirmed: this.consentBeneficiary,
                    beneficiaryName: this.patientName
                }
            });
            this.txnId = result?.txnId || '';
            this.otp = '';
            this.otpMode = 'enroll';
            this.step = 'otp';
            this.startResendWait();
            this.noteMock(result);
        } catch (e) {
            this.error = abhaErrorMessage(e, 'Could not send the code.');
        } finally {
            this.busy = false;
        }
    }

    /** Login code for an already-verified address (returning patient). */
    async requestLoginOtp(): Promise<void> {
        if (this.busy || !this.verifiedAddress) return;
        this.busy = true;
        this.error = '';
        try {
            const result = await this.dataService.invoke<any>('abdmAbhaRequestLoginOtp', {
                abhaAddress: this.verifiedAddress,
                ...(this.numberEntered && this.codeVia === 'aadhaar' ? { via: 'aadhaar' } : {})
            });
            this.txnId = result?.txnId || '';
            this.otp = '';
            this.otpMode = 'login';
            this.step = 'otp';
            this.startResendWait();
            this.noteMock(result);
        } catch (e) {
            this.error = abhaErrorMessage(e, 'Could not send the code.');
        } finally {
            this.busy = false;
        }
    }

    async confirmOtp(): Promise<void> {
        if (this.busy || this.otp.trim().length !== 6) return;
        this.busy = true;
        this.error = '';
        try {
            const method = this.otpMode === 'enroll' ? 'abdmAbhaConfirmOtp' : 'abdmAbhaConfirmLoginOtp';
            const result = await this.dataService.invoke<any>(method, {
                txnId: this.txnId,
                otp: this.otp.trim()
            });
            this.noteMock(result);
            this.verifiedNumber = result?.abhaNumber
                ? { abhaAddress: result.abhaAddress, abhaNumber: result.abhaNumber } : null;
            this.enrolled = null;
            if (this.otpMode === 'enroll' && result?.txnId) {
                this.enrolled = { abhaAddress: result.abhaAddress || '', name: result.name || '', txnId: result.txnId };
                this.resetContact(result.verifyMobile ? this.mobile.trim() : '');
                if (result.verifyMobile) {
                    this.step = 'contact';
                } else {
                    this.busy = false;
                    await this.openAddressStep();
                }
                return;
            }
            await this.showCard(result?.abhaAddress || '', result?.name || '');
        } catch (e) {
            this.error = abhaErrorMessage(e, 'Verification failed.');
        } finally {
            this.busy = false;
            // Left the page while ABDM was creating the ID: keep its answer.
            if (this.destroyed) this.keepDraft();
        }
    }

    openFind(): void {
        this.step = 'find';
        this.error = '';
        this.onFindMobileInput(this.findMobile);
    }

    onFindMobileInput(next: string): void {
        this.findMobile = next;
        // A list found for another number must not stay choosable.
        this.found = [];
        this.foundChoice = null;
        this.findMiss = false;
        this.findTxn = '';
    }

    async findByMobile(): Promise<void> {
        if (this.busy) return;
        this.onFindMobileInput(this.findMobile);
        this.error = '';
        const typed = this.findMobile.trim();
        if (!/^\d{10}$/.test(typed.replace(/\s/g, ''))) {
            this.error = 'Please enter a valid mobile number.';
            return;
        }
        this.busy = true;
        try {
            const result = await this.dataService.invoke<any>('abdmAbhaFindByMobile', { mobile: typed.replace(/\s/g, '') });
            // The number was edited while ABDM was answering.
            if (this.findMobile.trim() !== typed) return;
            this.found = result?.accounts || [];
            this.findTxn = result?.txnId || '';
            this.findMiss = !this.found.length;
            this.noteMock(result);
        } catch (e) {
            this.error = abhaErrorMessage(e, 'Could not search.');
        } finally {
            this.busy = false;
        }
    }

    async requestFoundOtp(): Promise<void> {
        if (this.busy || this.foundChoice === null) return;
        this.busy = true;
        this.error = '';
        try {
            const result = await this.dataService.invoke<any>('abdmAbhaFoundOtp', { txnId: this.findTxn, index: this.foundChoice });
            this.txnId = result?.txnId || '';
            this.otp = '';
            this.otpMode = 'found';
            this.step = 'otp';
            this.startResendWait();
            this.noteMock(result);
        } catch (e) {
            this.error = abhaErrorMessage(e, 'Could not send the code.');
        } finally {
            this.busy = false;
        }
    }

    private resetContact(value: string): void {
        this.contactValue = value;
        this.contactOtp = '';
        this.contactTxn = '';
        this.emailOpen = false;
        this.emailVerified = '';
    }

    onContactInput(next: string): void {
        this.contactValue = next;
        // A code belongs to the number or email it was sent to.
        this.contactTxn = '';
        this.contactOtp = '';
    }

    openEmail(): void {
        this.resetContact('');
        this.emailOpen = true;
        this.error = '';
    }

    async sendContactOtp(kind: ContactKind): Promise<void> {
        if (this.busy || !this.enrolled || !this.contactValue.trim()) return;
        this.busy = true;
        this.error = '';
        try {
            const result = await this.dataService.invoke<any>('abdmAbhaContactOtp', { txnId: this.enrolled.txnId, kind, value: this.contactValue.trim() });
            this.contactTxn = result?.txnId || this.enrolled.txnId;
            this.contactOtp = '';
            this.noteMock(result);
        } catch (e) {
            this.error = abhaErrorMessage(e, 'Could not send the code.');
        } finally {
            this.busy = false;
        }
    }

    async verifyContact(kind: ContactKind): Promise<void> {
        if (this.busy || !this.contactTxn || this.contactOtp.trim().length !== 6) return;
        this.busy = true;
        this.error = '';
        let verified = false;
        try {
            const result = await this.dataService.invoke<any>('abdmAbhaVerifyContact', { txnId: this.contactTxn, kind, otp: this.contactOtp.trim() });
            this.noteMock(result);
            verified = true;
        } catch (e) {
            // The transaction stays: the same screen takes the code again.
            this.error = abhaErrorMessage(e, 'Verification failed.');
        } finally {
            this.busy = false;
        }
        if (!verified) return;
        if (kind === 'email') this.emailVerified = this.contactValue.trim();
        else await this.openAddressStep();
    }

    get addressSuffix(): string {
        const current = this.enrolled?.abhaAddress || '';
        return current.includes('@') ? current.slice(current.indexOf('@')) : '@sbx';
    }

    get addressRules(): { text: string; met: boolean }[] {
        return abhaAddressRules(this.newAddress, this.addressSuffix);
    }

    get addressValid(): boolean {
        return this.addressRules.every((r) => r.met);
    }

    onAddressChoice(next: string): void {
        this.newAddress = String(next || '').trim().split('@')[0];
        this.addressTaken = false;
    }

    async openAddressStep(): Promise<void> {
        if (this.busy || !this.enrolled) return;
        this.step = 'address';
        this.error = '';
        this.onAddressChoice('');
        this.suggestions = [];
        this.busy = true;
        try {
            const result = await this.dataService.invoke<any>('abdmAbhaSuggest', { txnId: this.enrolled.txnId });
            this.suggestions = (result?.suggestions || []).map((name: string) => name.split('@')[0]).slice(0, 6);
        } catch (e) {
            // Suggestions are a convenience; a typed address still works.
            this.error = abhaErrorMessage(e, 'Could not load suggestions.');
        } finally {
            this.busy = false;
        }
    }

    async useNewAddress(): Promise<void> {
        if (this.busy || !this.enrolled || !this.addressValid) return;
        this.busy = true;
        this.error = '';
        this.addressTaken = false;
        try {
            const result = await this.dataService.invoke<any>('abdmAbhaSetAddress', {
                txnId: this.enrolled.txnId,
                abhaAddress: this.newAddress + this.addressSuffix,
                previous: this.enrolled.abhaAddress
            });
            this.noteMock(result);
            const abhaAddress = result?.abhaAddress || this.newAddress + this.addressSuffix;
            if (this.verifiedNumber) this.verifiedNumber = { ...this.verifiedNumber, abhaAddress };
            this.enrolled = { ...this.enrolled, abhaAddress };
        } catch (e) {
            const message = abhaErrorMessage(e, 'Could not save the address.');
            if (/already (exist|in use|taken)|not available/i.test(message)) this.addressTaken = true;
            else this.error = message;
            return;
        } finally {
            this.busy = false;
        }
        await this.keepAddress();
    }

    /** Goes to the card with the address as it now stands. */
    async keepAddress(): Promise<void> {
        if (this.busy || !this.enrolled) return;
        this.resetContact('');
        await this.showCard(this.enrolled.abhaAddress, this.enrolled.name);
    }

    async showCard(abhaAddress: string, name: string): Promise<void> {
        if (!abhaAddress) return;
        this.busy = true;
        this.error = '';
        try {
            const card = await this.dataService.invoke<any>('abdmAbhaCard', { abhaAddress });
            this.card = {
                ...(this.verifiedNumber?.abhaAddress === abhaAddress ? { abhaNumber: this.verifiedNumber.abhaNumber } : {}),
                abhaAddress,
                name: card?.name || name || '',
                gender: card?.gender,
                dateOfBirth: card?.dateOfBirth,
                imageBase64: card?.imageBase64,
                mimeType: card?.mimeType
            };
            this.noteMock(card);
            this.step = 'card';
        } catch (e) {
            this.error = abhaErrorMessage(e, 'Could not load the card.');
        } finally {
            this.busy = false;
        }
    }

    async link(name: string): Promise<void> {
        if (this.busy || !this.patientId) return;
        // A demo card carries a made-up ID, which never reaches a chart.
        if (this.demo && this.step === 'card') return;
        const abhaAddress = this.step === 'card' && this.card
            ? this.card.abhaAddress
            : this.verifiedAddress;
        if (!abhaAddress) return;
        // In demo mode only what the desk typed is kept: no made-up name or number.
        const abhaName = this.demo ? '' : name || '';
        this.busy = true;
        this.error = '';
        try {
            await this.dataService.invoke('abdmLinkAbha', {
                patientId: this.patientId,
                abhaAddress,
                abhaName,
                // Only for the address the number came with.
                ...(!this.demo && this.verifiedNumber?.abhaAddress === abhaAddress
                    ? { abhaNumber: this.verifiedNumber.abhaNumber } : {})
            });
            this.linked.emit({ abhaAddress, abhaName });
            this.linkedDone = true;
            this.close.emit();
        } catch (e) {
            this.error = abhaErrorMessage(e, 'Could not link the health ID.');
        } finally {
            this.busy = false;
        }
    }

    printCard(): void {
        preparePrint(documentName('Health-ID', this.card?.name || this.card?.abhaAddress));
        window.print();
    }

    /** Save the health ID card as a PDF (works offline, unlike print-to-PDF drivers). */
    downloadCard(): void {
        if (!this.card) return;
        const doc = this.createCardDoc();
        const file = `abha-card-${this.card.abhaAddress.replace(/[^a-zA-Z0-9@.-]/g, '_')}.pdf`;
        // ABDM's image is the card itself (ABHA number and QR included): it
        // fills the page in its own proportions.
        if (this.addCardImage(doc)) {
            doc.save(file);
            return;
        }
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(9);
        doc.setTextColor(100);
        doc.text('ABHA HEALTH ID CARD', 10, 12);
        doc.setFontSize(14);
        doc.setTextColor(20);
        doc.text(this.card.name || '', 10, 22, { maxWidth: 100 });
        doc.setFont('courier', 'bold');
        doc.setFontSize(12);
        doc.setTextColor(24, 104, 219);
        doc.text(this.card.abhaAddress, 10, 30);
        const details = [this.card.dateOfBirth, this.card.gender].filter(Boolean).join('  •  ');
        if (details) {
            doc.setFont('helvetica', 'normal');
            doc.setFontSize(9);
            doc.setTextColor(100);
            doc.text(details, 10, 37);
        }
        doc.setFontSize(8);
        doc.setTextColor(140);
        doc.text('Issued via ABDM. Verify at nalamdesk.', 10, 72);
        doc.save(file);
    }

    private addCardImage(doc: jsPDF): boolean {
        if (!this.card?.imageBase64) return false;
        try {
            const mime = this.card.mimeType || 'image/png';
            const data = `data:${mime};base64,${this.card.imageBase64}`;
            const image = doc.getImageProperties(data);
            const pageW = doc.internal.pageSize.getWidth();
            const pageH = doc.internal.pageSize.getHeight();
            const scale = Math.min(pageW / image.width, pageH / image.height);
            const w = image.width * scale;
            const h = image.height * scale;
            doc.addImage(data, mime.includes('jp') ? 'JPEG' : 'PNG', (pageW - w) / 2, (pageH - h) / 2, w, h);
            return true;
        } catch {
            return false; // an unreadable image leaves the text card
        }
    }

    /** Factory seam for the card PDF (lets tests substitute the document). */
    createCardDoc(): jsPDF {
        return new jsPDF({ unit: 'mm', format: [120, 80] });
    }

    private noteMock(result: any): void {
        if (!result?.mock) return;
        this.demo = true;
        if (!this.mockHint) this.mockHint = result?.hint || 'Mock gateway: demo data, nothing leaves this device.';
    }
}
