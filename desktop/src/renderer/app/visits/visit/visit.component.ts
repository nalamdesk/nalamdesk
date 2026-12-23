import { Component, ElementRef, HostListener, NgZone, OnDestroy, OnInit, ViewChild, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule, ReactiveFormsModule, FormBuilder, FormGroup, FormArray, Validators } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';

import { PdfService } from '../../services/pdf.service';
import { PrescriptionComponent } from '../../visits/prescription/prescription.component';
import { CatalogTypeaheadComponent } from '../../shared/components/catalog-typeahead/catalog-typeahead.component';
import { AuthService } from '../../services/auth.service';
import { DataService } from '../../services/api.service';
import { DialogService } from '../../shared/services/dialog.service';
import { ToastService } from '../../shared/services/toast.service';
import { DoctorPickService, SOLE_PRACTITIONER_REASON } from '../../shared/services/doctor-pick.service';
import { UnsavedWorkService } from '../../shared/services/unsaved-work.service';
import { draftSnapshot } from './visit-draft';
import { newRequestId } from '../../services/request-id';
import { combineLatest } from 'rxjs';
import { TranslatePipe } from '../../i18n/t.pipe';
import { I18nService } from '../../i18n/i18n.service';
import { VitalsFormComponent } from '../vitals/vitals-form.component';
import { ReasonDialogComponent } from '../../shared/components/reason-dialog/reason-dialog.component';
import { finalizeRxLines, formatRxIssues, rxLinesKey, sameRxOrder, isBlankRxLine } from '../../../../shared/prescription-order';
import { medicineMatchesAllergy } from '../../../../shared/allergy-match';
import { localDateISO } from '../../../../shared/local-date';
import { formatRxMedicineName } from '../../../../shared/rx-label';
import { LAB_TESTS } from '../../../../shared/lab-catalog';
import { DialogDirective } from '../../shared/directives/dialog.directive';

interface PrescriptionItem {
  medicine: string;
  frequency: string;
  duration?: string;
  instructions?: string;
}

interface Visit {
  id: number;
  date: string;
  diagnosis: string;
  diagnosis_type?: string;
  symptoms?: string;
  examination_notes?: string;
  prescription: PrescriptionItem[];
  amount_paid: number;
  patient_id?: number;
  doctor_id?: number;
  doctor_name?: string;
}

@Component({
  selector: 'app-visit',
  standalone: true,
  imports: [CommonModule, FormsModule, ReactiveFormsModule, PrescriptionComponent, CatalogTypeaheadComponent, VitalsFormComponent, ReasonDialogComponent, TranslatePipe, DialogDirective],
  template: `
    <div class="flex flex-1 min-h-0 bg-gray-50 font-sans overflow-hidden relative">
      
      <!-- Mobile Backdrop -->
      <div *ngIf="showMobileHistory" (click)="showMobileHistory = false" class="fixed inset-0 bg-black/50 z-40 md:hidden"></div>

      <!-- Left Panel: History & Context (Responsive Drawer) -->
      <div class="fixed inset-y-0 left-0 z-50 w-80 lg:w-72 2xl:w-80 bg-white border-r border-gray-200 flex flex-col h-full shadow-lg transition-transform duration-300 md:relative md:translate-x-0 md:shadow-none"
           [class.translate-x-0]="showMobileHistory"
           [class.-translate-x-full]="!showMobileHistory">
        
        <!-- Back & Header -->
        <div class="p-4 border-b bg-gray-50 flex justify-between items-start">
          <div>
            <button type="button" (click)="goBack()" class="text-xs text-gray-500 hover:text-blue-600 mb-2 flex items-center gap-1 font-medium max-md:min-h-11">
                <span class="text-lg">‹</span> {{ 'Back to Queue' | t }}
            </button>
            <div *ngIf="patient">
                <h2 class="font-bold text-lg text-gray-800 leading-tight">{{ patient.name }}</h2>
                <p class="text-xs text-gray-500 font-medium mt-1">{{ patient.age }} / {{ patient.gender }} • {{ patient.mobile }}</p>
            </div>
          </div>
          <!-- Close Drawer Button (Mobile Only) -->
           <button type="button" (click)="showMobileHistory = false" class="md:hidden text-gray-500 min-h-11 min-w-11 flex items-center justify-center" [attr.aria-label]="'Close history' | t">
             <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" class="w-5 h-5"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18 18 6M6 6l12 12" /></svg>
           </button>
        </div>

        <!-- Scrollable History List -->
        <!-- Desktop: every past visit opens in place, read only, beside today's notes -->
        <div *ngIf="wideScreen" class="flex-1 min-h-0 overflow-y-auto px-4 py-3" data-testid="past-visits">
          <h3 class="text-base font-bold text-gray-800 mb-1">{{ 'Past visits' | t }}</h3>
          <p *ngIf="history.length === 0" class="py-6 text-sm text-gray-500">{{ 'No previous visits.' | t }}</p>
          <ul class="divide-y divide-gray-200">
            <li *ngFor="let visit of history; let i = index; trackBy: trackVisit" data-testid="past-visit"
                class="py-2" [class.bg-blue-50]="editingVisitId === visit.id || viewedVisit?.id === visit.id">
              <button type="button" (click)="toggleVisit(visit, i)" [attr.aria-expanded]="isVisitOpen(visit, i)"
                      class="w-full text-left flex items-start gap-2 rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500">
                <span class="min-w-0 flex-1">
                  <span class="block text-xs text-gray-600">{{ visit.date | date:'mediumDate' }}<ng-container *ngIf="visit.doctor_name"> · {{ visit.doctor_name }}</ng-container></span>
                  <span class="block text-sm font-semibold text-gray-800 break-words">{{ visit.diagnosis || ('No Diagnosis' | t) }}</span>
                </span>
                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" aria-hidden="true"
                     class="mt-1 w-4 h-4 flex-none text-gray-500 transition-transform" [class.rotate-180]="isVisitOpen(visit, i)"><path stroke-linecap="round" stroke-linejoin="round" d="m19.5 8.25-7.5 7.5-7.5-7.5" /></svg>
              </button>
              <div *ngIf="isVisitOpen(visit, i)" class="mt-2 space-y-2 text-sm text-gray-700 break-words">
                <p *ngIf="visit.symptoms" class="whitespace-pre-line"><span class="sr-only">Subjective: </span>{{ visit.symptoms }}</p>
                <p *ngIf="visit.examination_notes" class="whitespace-pre-line"><span class="sr-only">Objective: </span>{{ visit.examination_notes }}</p>
                <ul *ngIf="visit.prescription?.length" aria-label="Medicines" class="space-y-0.5">
                  <li *ngFor="let line of visit.prescription">{{ medicineLine(line) }}</li>
                </ul>
                <div class="flex flex-wrap gap-x-4 gap-y-1">
                  <button type="button" *ngIf="canCopyVisit(visit)" (click)="copyVisit(visit)" data-testid="copy-visit"
                          class="text-sm font-semibold text-blue-700 hover:underline">{{ 'Copy diagnosis and medicines' | t }}</button>
                  <button type="button" *ngIf="canOpenVisit(visit)" (click)="openPastVisit(visit)" data-testid="open-visit"
                          class="text-sm font-semibold text-blue-700 hover:underline">{{ (isViewMode ? 'View this visit' : 'Edit this visit') | t }}</button>
                </div>
              </div>
            </li>
          </ul>
        </div>

        <div *ngIf="!wideScreen" class="flex-1 min-h-0 overflow-y-auto p-3 space-y-3 bg-gray-100/50">
           
           <!-- Last Visit PINNED CARD -->
           <div *ngIf="history.length > 0; else noHistory" class="bg-blue-50 border border-blue-200 rounded-lg p-3 shadow-sm relative group">
              <div class="flex justify-between items-start mb-2">
                 <span class="text-xs font-bold text-blue-800 uppercase tracking-wider">Last Visit</span>
                 <span class="text-xs text-blue-600">{{ history[0].date | date:'mediumDate' }}</span>
              </div>
              
              <div class="text-sm text-gray-800 font-medium mb-1 line-clamp-2" title="{{ history[0].diagnosis }}">
                {{ history[0].diagnosis || 'No Diagnosis' }}
              </div>
              
              <div class="text-xs text-gray-600 space-y-1 mb-3">
                 <div *ngFor="let med of history[0].prescription | slice:0:3">
                    • {{ med.medicine }}
                 </div>
                 <div *ngIf="(history[0].prescription?.length || 0) > 3" class="text-gray-500 italic">+ more</div>
              </div>

              <!-- COPY ACTION -->
              <button type="button" *ngIf="canEditChart" (click)="copyLastVisit()" class="w-full py-1.5 bg-white border border-blue-300 text-blue-700 text-xs font-bold rounded hover:bg-blue-100 hover:text-blue-900 transition flex items-center justify-center gap-2 shadow-sm">
                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor" class="w-4 h-4"><path stroke-linecap="round" stroke-linejoin="round" d="M15.666 3.888A2.25 2.25 0 0 0 13.5 2.25h-3c-1.03 0-1.9.693-2.166 1.638m7.332 0c.055.194.084.4.084.612v0a.75.75 0 0 1-.75.75H9a.75.75 0 0 1-.75-.75v0c0-.212.03-.418.084-.612m7.332 0c.646.049 1.288.11 1.927.184 1.1.128 1.907 1.077 1.907 2.185V19.5a2.25 2.25 0 0 1-2.25 2.25H6.75A2.25 2.25 0 0 1 4.5 19.5V6.257c0-1.108.806-2.057 1.907-2.185a48.472 48.472 0 0 1 1.927-.184" /></svg><span>Copy to Current</span>
              </button>
           </div>
           <ng-template #noHistory>
              <div class="text-center py-8 text-gray-500 text-sm italic">No previous visits.</div>
           </ng-template>

           <!-- Divider -->
           <div *ngIf="history.length > 1" class="text-xs font-bold text-gray-500 uppercase tracking-wider mt-4 mb-2 px-1">Older History</div>

           <!-- Older items -->
           <div *ngFor="let visit of history | slice:1" (click)="openPastVisit(visit)"
                class="bg-white border rounded p-3 transition shadow-sm"
                [class.hover:border-blue-400]="!isConsulting && !activeEncounterReadOnly" [class.cursor-pointer]="!isConsulting && !activeEncounterReadOnly"
                [class.opacity-60]="isConsulting || activeEncounterReadOnly"
                [class.ring-2]="editingVisitId === visit.id" [class.ring-blue-500]="editingVisitId === visit.id">
              <p class="text-xs text-gray-500 mb-1">{{ visit.date | date:'mediumDate' }}</p>
              <p class="text-sm font-medium text-gray-800 truncate">{{ visit.diagnosis }}</p>
           </div>
        </div>
      </div>

      <!-- Main Panel: The "Chart" (Vertical Document) -->
      <div class="flex-1 min-w-0 min-h-0 flex flex-col bg-white relative overflow-hidden">
        <div *ngIf="consultationLoadError" class="m-3 rounded border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 flex items-center justify-between gap-3">
          <span>{{ consultationLoadError }}</span>
          <button type="button" (click)="retryConsultationLoad()" class="rounded bg-amber-700 px-3 py-1.5 font-semibold text-white hover:bg-amber-800">Retry</button>
        </div>
        
        <!-- Header: who is being treated stays on screen -->
        <div class="flex-none min-h-16 py-2 border-b flex flex-wrap items-center justify-between px-4 2xl:px-8 bg-white z-20 gap-x-3 gap-y-2">
           <div class="flex flex-1 basis-48 min-w-0 items-center gap-2 md:gap-3">
               <button type="button" (click)="showMobileHistory = !showMobileHistory" class="md:hidden btn btn-ghost btn-square min-h-11 h-11 w-11"
                       [attr.aria-label]="'Patient history' | t" [title]="'Patient history' | t" [attr.aria-expanded]="showMobileHistory">
                   <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor" class="w-6 h-6" aria-hidden="true">
                     <path stroke-linecap="round" stroke-linejoin="round" d="M3.75 6.75h16.5M3.75 12h16.5m-16.5 5.25H12" />
                   </svg>
               </button>
               <div class="min-w-0">
                   <p class="text-xs font-semibold uppercase tracking-wider text-gray-500 truncate">{{ headerTitle | t }}</p>
                   <h1 #patientHeading tabindex="-1" data-testid="consult-patient-name" [title]="patient?.name || ''"
                       class="text-lg md:text-xl font-bold text-gray-800 truncate leading-tight focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 rounded">
                     {{ patient?.name || ((consultationLoadError ? 'Patient not loaded' : 'Loading patient…') | t) }}
                   </h1>
                   <p *ngIf="patient" class="text-xs text-gray-600 truncate" data-testid="consult-patient-meta">
                     {{ patient.age }} / {{ patient.gender }}<span *ngIf="tokenNo != null"> · {{ 'Token' | t }} #{{ tokenNo }}</span>
                   </p>
               </div>
                <span *ngIf="sourceBooking" class="hidden sm:inline text-[11px] max-md:text-xs font-semibold text-blue-700 bg-blue-50 border border-blue-200 rounded-full px-2 py-0.5 whitespace-nowrap"
                      title="Consultation from a scheduled booking">
                  Booked {{ sourceBooking.date }} {{ sourceBooking.time }}
                </span>
           </div>

           <div class="flex flex-wrap gap-2 items-center justify-end">
              <button type="button" *ngIf="editingVisitId && !isViewMode && currentUser?.role === 'admin'" (click)="deleteVisit()" class="border border-red-200 text-red-600 bg-white hover:bg-red-50 px-3 py-1 rounded text-sm font-medium transition">Mark entered-in-error</button>
              <button type="button" *ngIf="editingVisitId && !isViewMode" (click)="startNewVisit()" class="border border-blue-200 text-blue-600 bg-white hover:bg-blue-50 px-3 py-1 rounded text-sm font-medium transition">New Visit</button>
              <button type="button" *ngIf="canCorrectVisit" (click)="correctVisit()" data-testid="correct-visit"
                      class="max-md:min-h-11 border border-blue-200 text-blue-700 bg-white hover:bg-blue-50 px-3 py-1 rounded text-sm font-medium transition">{{ 'Correct this visit' | t }}</button>
              <div class="text-right flex items-center gap-2" *ngIf="isViewMode">
                  <div class="bg-gray-100 text-gray-700 px-2 py-1 rounded-full text-xs font-bold">VIEW</div>
              </div>
              <div class="text-right flex items-center gap-2" *ngIf="isLiveConsultation">
                  <div class="hidden md:block text-xs text-gray-500 uppercase tracking-wider font-bold">Status</div>
                  <div class="bg-green-100 text-green-800 px-2 py-1 rounded-full text-xs font-bold gap-1 flex items-center">
                    <span class="w-2 h-2 bg-green-500 rounded-full animate-pulse"></span> LIVE
                  </div>
              </div>
           </div>
        </div>

        <!-- Allergy status, always in view -->
        <div *ngIf="patient" class="flex-none max-h-20 overflow-y-auto border-b px-4 2xl:px-8 py-1.5 text-xs" data-testid="consult-allergy-line"
             [ngClass]="patientSafetyContext?.has_active_allergies ? 'bg-red-50 border-red-200 text-red-800 font-bold' : patientSafetyContext ? 'bg-white text-gray-600' : 'bg-amber-50 border-amber-200 text-amber-900 font-semibold'">
          <ng-container *ngIf="patientSafetyContext?.has_active_allergies">{{ 'Allergies' | t }}: <ng-container
            *ngFor="let a of patientSafetyContext.active_allergies; let last = last">{{ a.substance }}<span class="hidden lg:inline font-normal" *ngIf="a.reaction || allergyRisk(a)"> ({{ a.reaction }}{{ a.reaction && allergyRisk(a) ? ', ' : '' }}{{ allergyRisk(a) | t }})</span>{{ last ? '' : ', ' }}</ng-container></ng-container>
          <ng-container *ngIf="patientSafetyContext && !patientSafetyContext.has_active_allergies">{{ 'No allergies recorded' | t }}</ng-container>
          <ng-container *ngIf="!patientSafetyContext">{{ 'Allergy status unavailable' | t }}</ng-container>
        </div>
        <p class="sr-only" aria-live="polite" data-testid="consult-announcement">{{ announcement }}</p>

        <!-- SCROLLABLE DOCUMENT BODY -->
        <div #chartScroll class="flex-1 min-h-0 overflow-y-auto bg-gray-50/50 lg:bg-white" data-testid="consult-scroll">
           <div class="w-full px-4 2xl:px-8 py-4 md:py-8 lg:py-4 2xl:py-6">
              <form [formGroup]="visitForm" class="visit-chart space-y-6 lg:space-y-4">
                 
                 <!-- One child of the form, so the hidden half adds no spacing -->
                 <div>
                 <!-- From 1024px: problems and current medicines as two plain lines -->
                 <div class="hidden lg:block text-sm text-gray-800 space-y-0.5" data-testid="consult-background">
                     <p><span class="text-gray-500">{{ 'Problems' | t }}: </span>{{ problemList.length ? shownList(problemList, 'problems') : ((patientSafetyContext ? 'None recorded' : 'Unavailable') | t) }}
                       <button type="button" *ngIf="problemList.length > listLimit" (click)="toggleList('problems')" [attr.aria-expanded]="expandedLists.has('problems')"
                               class="ml-1 font-semibold text-blue-700 hover:underline">{{ (expandedLists.has('problems') ? 'Show less' : 'Show all') | t }}</button></p>
                     <p><span class="text-gray-500">{{ 'Taking now' | t }}: </span>{{ medicationList.length ? shownList(medicationList, 'medicines') : ((patientSafetyContext ? 'None recorded' : 'Unavailable') | t) }}
                       <button type="button" *ngIf="medicationList.length > listLimit" (click)="toggleList('medicines')" [attr.aria-expanded]="expandedLists.has('medicines')"
                               class="ml-1 font-semibold text-blue-700 hover:underline">{{ (expandedLists.has('medicines') ? 'Show less' : 'Show all') | t }}</button></p>
                 </div>

                 <!-- PATIENT CLINICAL SAFETY CONTEXT BANNER -->
                 <div class="rounded-lg border p-4 shadow-sm lg:hidden"
                      [ngClass]="patientSafetyContext?.has_active_allergies ? 'bg-red-50/70 border-red-200' : 'bg-white border-gray-200'">
                     <div class="flex flex-wrap items-center justify-between gap-2">
                         <div class="flex items-center gap-2">
                             <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor" class="w-4 h-4"><path stroke-linecap="round" stroke-linejoin="round" d="M9 12.75 11.25 15 15 9.75m-3-7.036A11.959 11.959 0 0 1 3.598 6 11.99 11.99 0 0 0 3 9.749c0 5.592 3.824 10.29 9 11.623 5.176-1.332 9-6.03 9-11.622 0-1.31-.21-2.571-.598-3.751h-.152c-3.196 0-6.1-1.248-8.25-3.285Z" /></svg>
                             <span class="font-bold text-xs text-gray-700 uppercase tracking-wider">Patient Safety Context</span>
                         </div>
                         <div class="flex items-center gap-2">
                             <span *ngIf="patientSafetyContext?.has_active_allergies" 
                                   class="px-2.5 py-0.5 rounded-full text-xs font-bold bg-red-600 text-white flex items-center gap-1 shadow-sm">
                                 <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" class="w-3.5 h-3.5"><path stroke-linecap="round" stroke-linejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126ZM12 15.75h.007v.008H12v-.008Z" /></svg>
                                 <span>{{ patientSafetyContext.active_allergies.length }} Active {{ patientSafetyContext.active_allergies.length === 1 ? 'Allergy' : 'Allergies' }}</span>
                                 <span *ngIf="patientSafetyContext.has_life_threatening_allergies" class="ml-1 uppercase text-[10px] max-md:text-xs bg-red-900 text-red-100 px-1 rounded">High Risk</span>
                             </span>
                             <span *ngIf="patientSafetyContext && !patientSafetyContext.has_active_allergies"
                                   class="px-2.5 py-0.5 rounded-full text-xs font-semibold bg-gray-100 text-gray-700" data-testid="allergy-none">
                                 {{ 'No allergies recorded' | t }}
                             </span>
                         </div>
                     </div>

                     <!-- Active Safety Details: flat groups on the banner surface, dividers not boxes -->
                     <div class="mt-3 pt-3 border-t border-gray-200 grid grid-cols-1 gap-4 md:grid-cols-3 md:gap-0 md:divide-x md:divide-gray-200 text-xs">
                         <!-- Active Allergies List -->
                         <div class="md:pr-4">
                             <div class="font-bold text-gray-700 uppercase tracking-wider text-[10px] max-md:text-xs mb-1.5">Known Allergies</div>
                             <div *ngIf="patientSafetyContext?.active_allergies?.length; else noActiveAllergies" class="flex flex-wrap gap-1">
                                 <span *ngFor="let a of patientSafetyContext.active_allergies"
                                       class="px-2 py-0.5 rounded text-[11px] max-md:text-xs font-semibold bg-red-100 text-red-800 border border-red-200"
                                       [title]="(a.reaction ? 'Reaction: ' + a.reaction : '') + (a.criticality ? ' (' + a.criticality + ' criticality)' : '')">
                                     {{ a.substance }}
                                 </span>
                             </div>
                             <ng-template #noActiveAllergies>
                                 <div class="text-gray-500 italic">None recorded</div>
                             </ng-template>
                         </div>

                         <!-- Active Problem List -->
                         <div class="md:px-4">
                             <div class="font-bold text-gray-700 uppercase tracking-wider text-[10px] max-md:text-xs mb-1.5">Active Problems</div>
                             <div *ngIf="patientSafetyContext?.active_conditions?.length; else noActiveConditions" class="flex flex-wrap gap-1">
                                 <span *ngFor="let c of patientSafetyContext.active_conditions"
                                       class="px-2 py-0.5 rounded text-[11px] max-md:text-xs font-medium bg-amber-50 text-amber-900 border border-amber-200">
                                     {{ c.condition_name }}
                                 </span>
                             </div>
                             <ng-template #noActiveConditions>
                                 <div class="text-gray-500 italic">None recorded</div>
                             </ng-template>
                         </div>

                         <!-- Current Medications -->
                         <div class="md:pl-4">
                             <div class="font-bold text-gray-700 uppercase tracking-wider text-[10px] max-md:text-xs mb-1.5">Current Medications</div>
                             <div *ngIf="patientSafetyContext?.active_medications?.length; else noActiveMeds" class="flex flex-wrap gap-1">
                                 <span *ngFor="let m of patientSafetyContext.active_medications"
                                       class="px-2 py-0.5 rounded text-[11px] max-md:text-xs font-medium bg-blue-50 text-blue-900 border border-blue-200">
                                     {{ m.medicine_name }} <span *ngIf="m.dosage" class="text-[10px] max-md:text-xs text-blue-700">({{ m.dosage }})</span>
                                 </span>
                             </div>
                             <ng-template #noActiveMeds>
                                 <div class="text-gray-500 italic">None recorded</div>
                             </ng-template>
                         </div>
                     </div>
                 </div>

                 </div>

                 <div class="visit-notes space-y-6 lg:space-y-4">
                 <!-- SECTION 1: SUBJECTIVE -->
                 <div class="bg-white p-4 2xl:p-6 rounded-lg shadow-sm border border-gray-200 lg:p-0 lg:2xl:p-0 lg:border-0 lg:shadow-none lg:rounded-none">
                    <div class="flex items-center gap-3 mb-4 lg:mb-2 text-gray-800">
                        <div class="w-8 h-8 rounded-full bg-blue-100 text-blue-600 flex items-center justify-center font-bold text-sm lg:hidden">S</div>
                        <h3 class="text-lg font-bold lg:text-base">Subjective</h3>
                    </div>
                    <textarea formControlName="symptoms" rows="3" placeholder="Chief complaints, history of present illness..." 
                        class="w-full p-3 lg:h-20 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none transition text-gray-700 placeholder-gray-500"></textarea>
                 </div>

                 <!-- SECTION 2: OBJECTIVE -->
                 <div class="bg-white p-4 2xl:p-6 rounded-lg shadow-sm border border-gray-200 lg:p-0 lg:2xl:p-0 lg:border-0 lg:shadow-none lg:rounded-none">
                    <div class="flex flex-col md:flex-row justify-between items-start md:items-center mb-4 lg:mb-2 gap-2">
                        <div class="flex items-center gap-3 text-gray-800">
                            <div class="w-8 h-8 rounded-full bg-blue-100 text-blue-700 flex items-center justify-center font-bold text-sm lg:hidden">O</div>
                            <h3 class="text-lg font-bold lg:text-base">Objective</h3>
                        </div>
                        <!-- Vitals Pill & Actions -->
                        <div class="flex items-center gap-2 flex-wrap">
                            <div *ngIf="hasVitalsToDisplay(patientVitals)" 
                                 (click)="openVitalsModal()" data-testid="vitals-pill"
                                 [title]="(visitVitals ? 'Click to view or amend vitals' : 'Click to record today’s vitals') | t"
                                 [ngClass]="visitVitals ? 'rounded-full' : 'rounded-lg'"
                                 class="bg-blue-50 text-blue-800 text-xs px-3 py-1.5 font-medium border border-blue-200 flex flex-wrap items-center gap-2.5 cursor-pointer hover:bg-blue-100 transition">
                                <span *ngIf="!visitVitals" class="font-bold text-amber-800" data-testid="vitals-earlier">{{ 'Last recorded {date}' | t: { date: (patientVitals.effective_time | date:'d MMM y') ?? '' } }}</span>
                                <span *ngIf="hasBp(patientVitals)">BP: <b>{{ patientVitals.systolic_bp }}/{{ patientVitals.diastolic_bp }}</b></span>
                                <span *ngIf="isVitalPresent(patientVitals.pulse)">Pulse: <b>{{ patientVitals.pulse }}</b></span>
                                <span *ngIf="isVitalPresent(patientVitals.temperature)">Temp: <b>{{ patientVitals.temperature }}</b></span>
                                <span *ngIf="isVitalPresent(patientVitals.spo2)">SpO2: <b>{{ patientVitals.spo2 }}%</b></span>
                                <span *ngIf="patientVitals.status === 'amended'" class="text-[10px] max-md:text-xs bg-blue-200 text-blue-900 px-1.5 py-0.5 rounded font-bold">Amended</span>
                            </div>

                            <button *ngIf="(!hasVitalsToDisplay(patientVitals) || !visitVitals) && canEditChart" 
                                    type="button" 
                                    (click)="openVitalsModal()"
                                    class="text-xs text-blue-700 hover:text-blue-900 border border-blue-200 hover:border-blue-400 bg-blue-50 px-2.5 py-1 rounded-full flex items-center gap-1 font-medium transition">
                                <span>+ Record Vitals</span>
                            </button>
                        </div>
                    </div>
                    <textarea formControlName="examination_notes" rows="3" placeholder="Physical exam findings, labs, observations..." 
                        class="w-full p-3 lg:h-20 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none transition text-gray-700 placeholder-gray-500"></textarea>
                 </div>

                 </div>

                 <!-- SECTION 3: ASSESSMENT -->
                 <div class="bg-white p-4 2xl:p-6 rounded-lg shadow-sm border border-gray-200 lg:p-0 lg:2xl:p-0 lg:border-0 lg:shadow-none lg:rounded-none">
                    <div class="flex items-center gap-3 mb-4 lg:mb-2 text-gray-800">
                        <div class="w-8 h-8 rounded-full bg-blue-100 text-blue-700 flex items-center justify-center font-bold text-sm lg:hidden">A</div>
                        <h3 class="text-lg font-bold lg:text-base">Assessment</h3>
                    </div>
                    <div class="grid grid-cols-1 md:grid-cols-4 gap-4">
                        <div class="md:col-span-3">
                             <label class="block text-xs font-bold text-gray-500 uppercase mb-1">Diagnosis <span class="text-red-600">*</span></label>
                             <app-catalog-typeahead
                                [value]="visitForm.get('diagnosis')?.value || ''"
                                [disabled]="!canEditChart"
                                placeholder="Primary Diagnosis"
                                testId="diagnosis-input"
                                [searchFn]="searchConditions"
                                [createFn]="createCondition"
                                (valueChange)="onDiagnosisTyped($event)"
                                (picked)="onConditionPicked($event)">
                             </app-catalog-typeahead>
                             <p *ngIf="visitForm.get('diagnosis')?.invalid && (visitForm.get('diagnosis')?.dirty)" class="text-xs text-red-600 mt-1">Diagnosis is required</p>
                        </div>
                        <div class="md:col-span-1">
                             <label class="block text-xs font-bold text-gray-500 uppercase mb-1">Type</label>
                             <select formControlName="diagnosis_type" class="w-full p-2.5 border border-gray-300 rounded bg-white">
                                <option value="">Select</option>
                                <option value="Provisional">Provisional</option>
                                <option value="Final">Final</option>
                             </select>
                        </div>
                    </div>
                    <!-- Review after: opens a follow-up on the Follow-ups list -->
                    <div *ngIf="isLiveConsultation" class="mt-4" data-testid="follow-up-picker">
                        <label class="block text-xs font-bold text-gray-500 uppercase mb-1">Review after</label>
                        <div class="flex flex-wrap items-center gap-2">
                            <button *ngFor="let opt of followUpPresets" type="button"
                                    class="btn btn-xs" [class.btn-primary]="visitForm.get('follow_up_date')?.value === followUpDateIn(opt.days)"
                                    [disabled]="!canEditChart" (click)="setFollowUpIn(opt.days)">{{ opt.label }}</button>
                            <input type="date" formControlName="follow_up_date" [min]="todayISO"
                                   aria-label="Review date" class="input input-bordered input-xs w-36" />
                            <button *ngIf="visitForm.get('follow_up_date')?.value" type="button" class="btn btn-xs btn-ghost"
                                    [disabled]="!canEditChart" (click)="visitForm.patchValue({ follow_up_date: '' })">Clear</button>
                            <span *ngIf="visitForm.get('follow_up_date')?.value as due" class="text-xs text-gray-500">
                                Review on {{ due | date:'EEE, d MMM' }}. It appears on the Follow-ups list.
                            </span>
                        </div>
                    </div>
                 </div>

                 <!-- SECTION 4: PLAN (Rx) -->
                 <div class="bg-white p-4 2xl:p-6 rounded-lg shadow-sm border border-gray-200 lg:p-0 lg:2xl:p-0 lg:border-0 lg:shadow-none lg:rounded-none">
                    <div class="flex items-center gap-3 mb-4 lg:hidden text-gray-800">
                        <div class="w-8 h-8 rounded-full bg-blue-100 text-blue-700 flex items-center justify-center font-bold text-sm lg:hidden">P</div>
                        <h3 class="text-lg font-bold">Plan & Rx</h3>
                    </div>
                    
                    <app-prescription 
                        [initialData]="currentPrescription"
                        [disabled]="!canEditChart"
                        (changed)="updatePrescription($event)">
                    </app-prescription>

                    <div class="lg:flex lg:flex-wrap lg:items-end lg:justify-between lg:gap-x-6">
                    <!-- Investigations: ordered here, results entered on the patient's chart -->
                    <div *ngIf="isLiveConsultation || selectedInvestigations().length" class="mt-4 lg:flex-1" data-testid="investigations">
                        <label class="block text-xs font-bold text-gray-500 uppercase mb-1">Investigations</label>
                        <div class="flex flex-wrap items-center gap-2">
                            <span *ngFor="let t of selectedInvestigations()" class="badge badge-outline gap-1 py-3" [attr.data-testid]="'inv-' + t.code">
                                {{ t.name }}
                                <button *ngIf="isLiveConsultation && canEditChart && t.status !== 'resulted'" type="button" class="text-gray-500 hover:text-red-600"
                                        [attr.aria-label]="'Remove ' + t.name" (click)="removeInvestigation(t.code)">×</button>
                            </span>
                            <select *ngIf="isLiveConsultation && canEditChart" class="select select-bordered select-xs w-56" aria-label="Add investigation"
                                    (change)="addInvestigation($any($event.target).value); $any($event.target).value = ''">
                                <option value="">+ Add test…</option>
                                <option *ngFor="let t of availableInvestigations()" [value]="t.code">{{ t.name }}</option>
                            </select>
                        </div>
                    </div>

                    <!-- Stored orders for this visit (#20): number, version, status trail -->
                    <div *ngIf="visitOrders.length" class="mt-3 rounded border border-gray-200 bg-gray-50 p-3 text-xs text-gray-600 lg:order-last lg:w-full lg:rounded-none lg:border-x-0 lg:border-b-0 lg:bg-transparent lg:px-0" data-testid="rx-orders">
                        <div *ngFor="let order of visitOrders" class="flex flex-wrap items-center gap-x-2 gap-y-0.5 py-0.5">
                            <span class="font-mono font-bold text-gray-800">{{ order.rx_number }}</span>
                            <span>v{{ order.version }}</span>
                            <span class="rounded px-1.5 py-0.5 font-semibold"
                                  [class.bg-green-100]="order.status === 'active'" [class.text-green-800]="order.status === 'active'"
                                  [class.bg-gray-200]="order.status !== 'active'" [class.text-gray-700]="order.status !== 'active'">{{ rxStatusLabel(order.status) }}</span>
                            <span>{{ order.requester?.name }} · {{ order.authored_at | date:'medium' }}</span>
                            <span *ngIf="order.replaces_rx_number">replaces {{ order.replaces_rx_number }}</span>
                            <span *ngIf="order.print_count">printed {{ order.print_count }}×</span>
                            <span *ngIf="order.status_reason" class="italic">{{ order.status_reason }}</span>
                        </div>
                        <button *ngIf="activeOrder && canCancelPrescription" type="button" (click)="showRxCancelDialog = true"
                                class="mt-2 text-xs text-red-600 border border-red-200 hover:bg-red-50 px-2.5 py-1 rounded">Cancel prescription</button>
                    </div>

                    <div class="mt-6 pt-4 border-t w-full md:w-1/3 lg:mt-4 lg:pt-0 lg:border-t-0 lg:w-36 lg:ml-auto">
                         <label class="block text-xs font-bold text-gray-500 uppercase mb-1">Total Fee (₹)</label>
                         <input type="number" formControlName="amount_paid" class="w-full p-2 lg:py-1 border border-gray-300 rounded font-mono font-bold text-gray-700">
                    </div>
                    </div>
                 </div>
                 
                 <!-- SECTION 5: BILLING -->
                 <div *ngIf="canBill && billingVisitId" class="bg-white p-4 2xl:p-6 rounded-lg shadow-sm border border-gray-200 lg:p-0 lg:2xl:p-0 lg:border-0 lg:shadow-none lg:rounded-none">
                    <div class="flex items-center gap-3 mb-4 lg:mb-2 text-gray-800">
                        <div class="w-8 h-8 rounded-full bg-blue-100 text-blue-700 flex items-center justify-center font-bold text-sm lg:hidden">₹</div>
                        <h3 class="text-lg font-bold lg:text-base">Billing</h3>
                    </div>

                    <div *ngIf="billingLoading && invoices.length === 0" class="text-sm text-gray-500">Loading invoices…</div>

                    <div *ngFor="let invoice of invoices" class="border border-gray-200 rounded-lg mb-3 overflow-hidden">
                        <div class="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 bg-gray-50">
                            <div class="flex items-center gap-2">
                                <span class="font-mono font-bold text-sm text-gray-800">{{ invoice.number }}</span>
                                <span class="px-2 py-0.5 rounded uppercase text-[10px] max-md:text-xs font-bold"
                                      [ngClass]="invoice.status === 'paid' ? 'bg-green-100 text-green-700' : invoice.status === 'voided' ? 'bg-gray-200 text-gray-600' : invoice.status === 'refunded' ? 'bg-red-100 text-red-700' : invoice.status === 'partial' ? 'bg-amber-100 text-amber-700' : 'bg-blue-100 text-blue-700'">{{ invoice.status }}</span>
                            </div>
                            <div class="text-sm text-gray-600">Total <span class="font-mono font-bold text-gray-800">₹{{ invoice.total }}</span>
                                · Paid <span class="font-mono text-gray-800">₹{{ invoice.balance?.paid }}</span>
                                · Due <span class="font-mono font-bold" [ngClass]="invoice.balance?.due > 0 ? 'text-red-600' : 'text-green-700'">₹{{ invoice.balance?.due }}</span></div>
                        </div>
                        <div class="px-4 py-2 text-xs text-gray-600">
                            <div *ngFor="let item of invoice.items" class="flex justify-between py-0.5">
                                <span>{{ item.description }} × {{ item.quantity }}</span>
                                <span class="font-mono">₹{{ item.amount }}</span>
                            </div>
                            <div *ngIf="invoice.discount > 0" class="flex justify-between py-0.5"><span>Discount</span><span class="font-mono">−₹{{ invoice.discount }}</span></div>
                            <div *ngIf="invoice.tax > 0" class="flex justify-between py-0.5"><span>Tax</span><span class="font-mono">+₹{{ invoice.tax }}</span></div>
                        </div>
                        <div class="px-4 py-2 border-t border-gray-100">
                            <div *ngFor="let payment of invoice.payments" class="flex flex-wrap items-center justify-between gap-2 py-1.5 text-xs border-b border-dashed border-gray-100 last:border-0">
                                <div>
                                    <span class="font-mono font-bold text-gray-700">{{ payment.receipt_no }}</span>
                                    <span class="ml-2 px-1.5 py-0.5 rounded uppercase text-[10px] max-md:text-xs font-bold"
                                          [ngClass]="payment.kind === 'reversal' ? 'bg-red-100 text-red-700' : 'bg-green-100 text-green-700'">{{ payment.kind }}</span>
                                    <span class="ml-2 font-mono">₹{{ payment.amount }}</span>
                                    <span class="ml-2 text-gray-500">{{ payment.method }}<span *ngIf="payment.reference"> · {{ payment.reference }}</span></span>
                                    <span *ngIf="payment.reason" class="ml-2 text-gray-500 italic">{{ payment.reason }}</span>
                                </div>
                                <div class="flex items-center gap-2">
                                    <button type="button" *ngIf="payment.kind === 'payment'" (click)="openReceipt(invoice, payment, true)" class="text-blue-600 hover:underline">Receipt</button>
                                    <button type="button" *ngIf="payment.kind === 'payment'" (click)="refundPayment(payment)" class="text-gray-500 hover:text-red-600 hover:underline">{{ refundForm.paymentId === payment.id ? 'Cancel' : 'Refund' }}</button>
                                </div>
                            </div>
                            <div *ngIf="isRefunding(invoice)"
                                 class="flex flex-wrap items-end gap-2 py-2 bg-red-50/50 rounded px-2 mt-1">
                                <div>
                                    <label class="block text-[11px] max-md:text-xs font-bold text-gray-500 uppercase">Refund amount</label>
                                    <input type="number" [(ngModel)]="refundForm.amount" [ngModelOptions]="{standalone: true}" min="0" step="0.01" class="border p-1.5 rounded text-sm font-mono w-28" />
                                </div>
                                <div class="flex-1 min-w-[180px]">
                                    <label class="block text-[11px] max-md:text-xs font-bold text-gray-500 uppercase">Reason (required)</label>
                                    <input [(ngModel)]="refundForm.reason" [ngModelOptions]="{standalone: true}" placeholder="Why is this refunded?" class="w-full border p-1.5 rounded text-sm" />
                                </div>
                                <button type="button" (click)="refundPayment(refundingPayment(invoice))" class="px-3 py-1.5 text-sm bg-red-600 text-white rounded hover:bg-red-700">Confirm refund</button>
                            </div>
                            <div *ngIf="invoice.status !== 'paid' && invoice.status !== 'voided'" class="flex flex-wrap items-end gap-2 pt-2">
                                <div>
                                    <label class="block text-[11px] max-md:text-xs font-bold text-gray-500 uppercase">Amount</label>
                                    <input type="number" [(ngModel)]="payFormFor(invoice.id).amount" [ngModelOptions]="{standalone: true}" min="0" step="0.01" placeholder="0.00" class="border p-1.5 rounded text-sm font-mono w-28" />
                                </div>
                                <div>
                                    <label class="block text-[11px] max-md:text-xs font-bold text-gray-500 uppercase">Method</label>
                                    <select [(ngModel)]="payFormFor(invoice.id).method" [ngModelOptions]="{standalone: true}" class="border p-1.5 rounded text-sm bg-white">
                                        <option value="cash">Cash</option>
                                        <option value="upi">UPI</option>
                                        <option value="card">Card</option>
                                    </select>
                                </div>
                                <div class="flex-1 min-w-[140px]">
                                    <label class="block text-[11px] max-md:text-xs font-bold text-gray-500 uppercase">Reference</label>
                                    <input [(ngModel)]="payFormFor(invoice.id).reference" [ngModelOptions]="{standalone: true}" placeholder="Txn / bill no." class="w-full border p-1.5 rounded text-sm font-mono" />
                                </div>
                                <button type="button" (click)="recordPayment(invoice)" [disabled]="billingLoading" class="px-4 py-1.5 text-sm bg-blue-600 text-white font-medium rounded hover:bg-blue-700 disabled:opacity-50">Record payment</button>
                            </div>
                            <div class="flex flex-wrap items-center justify-between gap-2 pt-2">
                                <button type="button" (click)="openReceipt(invoice, invoice.payments?.[invoice.payments.length - 1] || null, true)" [disabled]="!invoice.payments?.length" class="text-xs text-blue-600 hover:underline disabled:opacity-40">Print last receipt</button>
                                <div *ngIf="invoice.status !== 'voided'" class="flex items-center gap-2">
                                    <input [(ngModel)]="voidReason[invoice.id]" [ngModelOptions]="{standalone: true}" placeholder="Void reason" class="border p-1.5 rounded text-xs w-40" />
                                    <button type="button" (click)="voidInvoice(invoice)" [disabled]="!(voidReason[invoice.id] || '').trim()" class="text-xs text-red-600 border border-red-200 hover:bg-red-50 px-2.5 py-1 rounded disabled:opacity-40">Void</button>
                                </div>
                                <span *ngIf="invoice.status === 'voided'" class="text-xs text-gray-500 italic">Voided: {{ invoice.void_reason }}</span>
                            </div>
                        </div>
                    </div>

                    <div class="border-t pt-3 mt-1">
                        <div class="text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">New invoice for this visit</div>
                        <div *ngFor="let line of newChargeItems; let i = index" class="flex flex-wrap items-end gap-2 mb-2">
                            <div class="flex-1 min-w-[180px]">
                                <input [(ngModel)]="line.description" [ngModelOptions]="{standalone: true}" placeholder="Charge description" class="w-full border p-1.5 rounded text-sm" />
                            </div>
                            <div>
                                <input type="number" [(ngModel)]="line.quantity" [ngModelOptions]="{standalone: true}" min="1" step="1" placeholder="Qty" class="border p-1.5 rounded text-sm font-mono w-20" />
                            </div>
                            <div>
                                <input type="number" [(ngModel)]="line.rate" [ngModelOptions]="{standalone: true}" min="0" step="0.01" placeholder="Rate ₹" class="border p-1.5 rounded text-sm font-mono w-28" />
                            </div>
                            <button type="button" (click)="removeChargeLine(i)" class="text-gray-400 hover:text-red-600 text-sm px-2" aria-label="Remove line">✕</button>
                        </div>
                        <div class="flex flex-wrap items-center gap-2">
                            <button type="button" (click)="addChargeLine()" class="text-sm text-blue-600 border border-blue-200 hover:bg-blue-50 px-3 py-1.5 rounded">+ Charge line</button>
                            <button type="button" (click)="createInvoice()" [disabled]="billingLoading || !hasManualChargeLines()" class="px-4 py-1.5 text-sm bg-blue-600 text-white font-medium rounded hover:bg-blue-700 disabled:opacity-50">Create invoice</button>
                            <span class="text-[11px] max-md:text-xs text-gray-500">Consultation fee is added once per visit, per clinic settings.</span>
                        </div>
                    </div>
                 </div>
              </form>
           </div>
        </div>

        <!-- STICKY FOOTER ACTION BAR -->
        <div class="flex-none bg-white border-t px-3 md:px-4 2xl:px-8 flex flex-wrap items-center justify-between z-30 gap-2 md:gap-3 pt-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] md:min-h-20" data-testid="consult-actions">
            <div class="flex gap-3 md:max-2xl:gap-1" [class.max-md:hidden]="isLiveConsultation">
               <button *ngIf="isViewMode" type="button" (click)="downloadVisitPdf()" [disabled]="!viewedVisit" class="max-md:min-h-11 px-4 py-2 rounded bg-gray-800 text-white hover:bg-gray-900 font-medium transition disabled:opacity-50">
                 Download PDF
               </button>
               <button *ngIf="!isViewMode" type="button" (click)="printPrescription()" class="max-md:min-h-11 px-4 md:max-2xl:px-2 md:max-2xl:text-sm py-2 rounded text-gray-600 hover:bg-gray-100 font-medium transition">
                 {{ (isLiveConsultation ? 'Print draft' : 'Print') | t }}
               </button>
               <button *ngIf="isLiveConsultation" type="button" (click)="postponeConsult()" class="px-4 md:max-2xl:px-2 md:max-2xl:text-sm py-2 rounded text-blue-600 border border-transparent hover:border-blue-200 hover:bg-blue-50 font-medium transition">
                  {{ 'Postpone' | t }}
               </button>
            </div>

            <div class="order-first w-full md:order-none md:w-auto md:ml-auto flex items-center justify-end gap-2 text-xs" role="status" data-testid="consult-save-status"
                 [class.hidden]="!saveStatus">
              <span *ngIf="saveStatus === 'saving'" class="text-gray-600">{{ 'Saving' | t }}</span>
              <span *ngIf="saveStatus === 'unsaved'" class="font-semibold text-amber-700">{{ 'Unsaved changes' | t }}</span>
              <span *ngIf="saveStatus === 'saved'" class="text-gray-600">{{ 'Saved at {time}' | t: { time: (savedAt | date:'shortTime') ?? '' } }}</span>
              <ng-container *ngIf="saveStatus === 'failed'">
                <span class="font-semibold text-red-700">{{ 'Not saved' | t }}</span>
                <button type="button" (click)="saveVisit()" [disabled]="actionInFlight" class="max-md:min-h-11 px-2 font-semibold text-blue-700 hover:underline">{{ 'Retry' | t }}</button>
              </ng-container>
            </div>

            <div class="flex flex-1 md:flex-initial min-w-0 flex-wrap gap-2 md:gap-3 md:max-2xl:gap-2 items-center justify-end" [class.md:ml-auto]="!saveStatus">
               <ng-container *ngIf="canEditChart; else noConsult">
                  <!-- Classic Save -->
                   <button type="button" (click)="saveVisit()" [disabled]="!visitForm.valid || actionInFlight" class="max-md:min-h-11 max-md:flex-1 max-md:text-sm px-3 md:px-3 2xl:px-4 md:max-2xl:text-sm py-2 rounded border border-gray-300 text-gray-600 hover:bg-gray-50 hover:text-gray-800 transition disabled:opacity-50 font-medium" [class.max-md:hidden]="editingVisitId">
                     {{ 'Save Progress' | t }}
                   </button>

                   <!-- Finish & Exit -->
                   <button *ngIf="isLiveConsultation" type="button" (click)="endConsult()" [disabled]="!visitForm.valid || actionInFlight" class="hidden md:block px-3 2xl:px-4 md:max-2xl:text-sm py-2 rounded border border-blue-200 text-blue-700 hover:bg-blue-50 transition disabled:opacity-50 font-medium">
                     {{ 'Finish & Exit' | t }}
                   </button>

                   <button *ngIf="isLiveConsultation" type="button" (click)="finishAndPrint()" [disabled]="!visitForm.valid || actionInFlight" data-testid="finish-print"
                           class="hidden md:block px-3 2xl:px-4 md:max-2xl:text-sm py-2 rounded border border-blue-200 text-blue-700 hover:bg-blue-50 transition disabled:opacity-50 font-medium">
                     {{ 'Finish & Print' | t }}
                   </button>

                   <!-- HERO ACTION: FINISH & NEXT -->
                   <button *ngIf="isLiveConsultation" type="button" (click)="finishAndNext()" [disabled]="!visitForm.valid || actionInFlight" class="max-md:min-h-11 max-md:flex-1 max-md:text-sm px-3 2xl:px-6 md:max-2xl:text-sm py-2 rounded bg-primary hover:brightness-90 text-white font-bold shadow-sm transition disabled:opacity-50 flex items-center justify-center gap-2">
                     <span>{{ 'Finish & Next' | t }}</span>
                   </button>

                   <button type="button" *ngIf="editingVisitId" (click)="saveVisit()" [disabled]="!visitForm.valid" class="max-md:min-h-11 max-md:flex-1 px-6 py-2 rounded bg-primary text-white font-bold hover:brightness-90 transition disabled:opacity-50 shadow-sm">
                      Update Record
                   </button>
               </ng-container>

                <ng-template #noConsult>
                    <div class="text-sm text-gray-500 italic">Read-only mode</div>
                </ng-template>

               <!-- Phone: the remaining live actions -->
               <div *ngIf="isLiveConsultation" class="md:hidden relative" (keydown.escape)="showMoreActions = false">
                 <button type="button" (click)="showMoreActions = !showMoreActions" [attr.aria-expanded]="showMoreActions" aria-haspopup="true" data-testid="consult-more"
                         class="min-h-11 min-w-11 px-3 py-2 rounded border border-gray-300 text-sm font-medium text-gray-700">{{ 'More' | t }}</button>
                 <ng-container *ngIf="showMoreActions">
                   <div class="fixed inset-0 z-40" (click)="showMoreActions = false"></div>
                   <div class="absolute bottom-full right-0 mb-2 z-50 w-56 rounded-lg border border-gray-200 bg-white p-1 shadow-lg" data-testid="consult-more-menu">
                     <button type="button" (click)="showMoreActions = false; endConsult()" [disabled]="!visitForm.valid || actionInFlight" class="w-full min-h-11 px-3 text-left rounded text-sm font-medium text-blue-700 hover:bg-blue-50 disabled:opacity-50">{{ 'Finish & Exit' | t }}</button>
                     <button type="button" (click)="showMoreActions = false; postponeConsult()" class="w-full min-h-11 px-3 text-left rounded text-sm font-medium text-blue-700 hover:bg-blue-50">{{ 'Postpone' | t }}</button>
                     <button type="button" (click)="showMoreActions = false; printPrescription()" class="w-full min-h-11 px-3 text-left rounded text-sm font-medium text-gray-700 hover:bg-gray-50">{{ 'Print draft' | t }}</button>
                   </div>
                 </ng-container>
               </div>
             </div>
         </div>

      </div>

      <!-- Vitals Modal -->
      <app-vitals-form *ngIf="showVitalsModal"
          [patientId]="patientId"
          [visitId]="encounterId ?? editingVisitId"
          [recordedAt]="editingVisitId ? editingVisitDate : null"
          [existingVitals]="visitVitals"
          (closeDialog)="closeVitalsModal()"
          (vitalsSaved)="onVitalsSaved($event)">
      </app-vitals-form>

      <!-- Leaving with unsaved changes: safest choice first -->
      <div *ngIf="leavePrompt" appDialog (appDialogClose)="decideLeave('stay')" role="alertdialog" aria-labelledby="leave-title" aria-describedby="leave-text"
           class="fixed inset-0 z-[110] flex items-center justify-center bg-black/50 p-4">
        <div class="w-full max-w-md rounded-lg border border-gray-200 bg-white p-5 shadow-xl" data-testid="leave-dialog">
          <h2 id="leave-title" class="text-lg font-bold text-gray-800">{{ 'Unsaved changes' | t }}</h2>
          <p id="leave-text" class="mt-2 text-sm text-gray-600">
            {{ (leavePrompt.canSave ? 'The notes on this screen have not been saved.' : 'Your session has ended. The notes on this screen are not saved, and leaving will clear them.') | t }}
          </p>
          <div class="mt-5 flex flex-col gap-2 md:flex-row md:flex-wrap md:justify-end">
            <button type="button" #stayButton (click)="decideLeave('stay')" class="min-h-11 md:min-h-0 rounded border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50">{{ 'Stay' | t }}</button>
            <button type="button" *ngIf="leavePrompt.canSave" (click)="decideLeave('save')" class="min-h-11 md:min-h-0 rounded bg-primary px-4 py-2 text-sm font-bold text-white hover:brightness-90">{{ 'Save and leave' | t }}</button>
            <button type="button" (click)="decideLeave('discard')" class="min-h-11 md:min-h-0 rounded border border-red-200 bg-white px-4 py-2 text-sm font-medium text-red-700 hover:bg-red-50">{{ 'Leave without saving' | t }}</button>
          </div>
        </div>
      </div>

      <!-- Finish & Print: the visit is closed; print, then choose where to go -->
      <div *ngIf="finished" appDialog role="dialog" aria-labelledby="finished-title" aria-describedby="finished-text"
           class="fixed inset-0 z-[110] flex items-center justify-center bg-black/50 p-4">
        <div class="w-full max-w-md rounded-lg border border-gray-200 bg-white p-5 shadow-xl" data-testid="finished-dialog">
          <h2 id="finished-title" class="text-lg font-bold text-gray-800">{{ 'Consultation finished' | t }}</h2>
          <p id="finished-text" role="status" class="mt-2 text-sm" [class.text-red-700]="finished.print === 'failed'" [class.text-gray-600]="finished.print !== 'failed'">
            {{ (finished.print === 'printing' ? 'Preparing the prescription…' : finished.print === 'failed' ? 'The visit is saved, but the prescription could not be printed.' : 'The prescription PDF is ready.') | t }}
          </p>
          <div class="mt-5 flex flex-col gap-2 md:flex-row md:flex-wrap md:justify-end">
            <button type="button" *ngIf="finished.print === 'failed'" (click)="printFinished(finished.visitId)" data-testid="retry-print"
                    class="min-h-11 md:min-h-0 rounded-md border border-blue-200 px-4 py-2 text-sm font-medium text-blue-700 hover:bg-blue-50">{{ 'Retry print' | t }}</button>
            <button type="button" (click)="leaveFinished('queue')" [disabled]="finished.print === 'printing'"
                    class="min-h-11 md:min-h-0 rounded-md border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50">{{ 'Back to Queue' | t }}</button>
            <button type="button" #nextPatientButton (click)="leaveFinished('next')" [disabled]="finished.print === 'printing'"
                    class="min-h-11 md:min-h-0 rounded-md bg-primary px-4 py-2 text-sm font-bold text-white hover:brightness-90 disabled:opacity-50">{{ 'Next patient' | t }}</button>
          </div>
        </div>
      </div>

      <!-- Allergy Conflict Modal -->
      <div *ngIf="showAllergyOverrideModal" appDialog [confirmDiscard]="false" (appDialogClose)="cancelAllergyOverride()" role="alertdialog"
           class="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
        <div class="bg-white rounded-lg shadow-lg w-full max-w-lg overflow-hidden flex flex-col border border-red-200">
            <div class="bg-red-50 border-b border-red-100 px-6 py-4 flex items-center justify-between">
                <div class="flex items-center gap-2">
                    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor" class="w-5 h-5 text-red-700"><path stroke-linecap="round" stroke-linejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126ZM12 15.75h.007v.008H12v-.008Z" /></svg>
                    <h3 class="text-base font-bold text-red-800">Prescribing Allergy Alert</h3>
                </div>
                <button type="button" (click)="cancelAllergyOverride()" class="dialog-close text-gray-500 hover:text-gray-600" aria-label="Close"><svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" class="w-4 h-4"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18 18 6M6 6l12 12" /></svg></button>
            </div>
            <div class="p-6 space-y-4">
                <p class="text-sm text-gray-700">
                    One or more prescribed medications conflict with the patient's recorded allergies:
                </p>
                <div class="space-y-2">
                    <div *ngFor="let conflict of activeAllergyConflicts" class="p-3 bg-red-50/70 border border-red-200 rounded-lg text-xs space-y-1">
                        <div class="font-bold text-red-900 flex justify-between">
                            <span>Prescribed: {{ conflict.medicine }}</span>
                            <span class="uppercase px-1.5 py-0.5 rounded bg-red-200 text-red-800 text-[10px] max-md:text-xs">{{ conflict.criticality }} risk</span>
                        </div>
                        <div class="text-red-700">Patient Allergy: <b>{{ conflict.substance }}</b></div>
                        <div *ngIf="conflict.reaction" class="text-red-600 italic">Reaction: {{ conflict.reaction }}</div>
                    </div>
                </div>
                <div>
                    <label for="allergy-override-reason" class="block text-xs font-bold text-gray-700 uppercase mb-1">
                        Clinical Override Rationale <span class="text-red-600">*</span>
                    </label>
                    <textarea id="allergy-override-reason" required [(ngModel)]="overrideReasonInput" rows="3" 
                              placeholder="e.g. Desensitization complete, patient tolerated previously, or emergency benefit outweighs risk..."
                              class="w-full border p-2.5 rounded text-sm outline-none focus:ring-2 focus:ring-red-500 border-gray-300"></textarea>
                    <p class="text-[11px] max-md:text-xs text-gray-500 mt-1">An override reason is required by clinical safety policy to prescribe this medication.</p>
                </div>
            </div>
            <div class="bg-gray-50 border-t px-6 py-3 flex justify-between items-center">
                <button type="button" (click)="cancelAllergyOverride()" class="px-4 py-2 text-sm text-gray-600 hover:bg-gray-200 rounded border bg-white">
                    Cancel & Modify Rx
                </button>
                <button type="button" (click)="confirmAllergyOverride()" 
                        [disabled]="!overrideReasonInput.trim()"
                        class="px-5 py-2 text-sm bg-red-600 text-white font-bold rounded hover:bg-red-700 disabled:opacity-50 shadow-sm transition">
                    Acknowledge & Override
                </button>
            </div>
        </div>
      </div>
    </div>

    <!-- Receipt modal (print-scoped; maps to stored transactions) -->
    <div *ngIf="showReceipt && receiptInvoice" appDialog (appDialogClose)="showReceipt = false" class="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4 print-scope-receipt">
      <div class="bg-white rounded-lg shadow-xl w-full max-w-md max-h-[90vh] overflow-y-auto">
        <div class="p-8 relative">
          <div *ngIf="receiptReprint" class="absolute inset-0 flex items-center justify-center pointer-events-none">
            <span class="text-6xl font-black text-gray-200 rotate-[-20deg] tracking-widest">DUPLICATE</span>
          </div>
          <div class="text-center border-b pb-4 mb-4">
            <h2 class="text-xl font-bold text-gray-900">{{ clinicName || 'Clinic' }}</h2>
            <p class="text-xs text-gray-500">Payment receipt{{ receiptReprint ? ' (reprint)' : '' }}</p>
          </div>
          <div class="text-sm space-y-1 mb-4">
            <div class="flex justify-between"><span class="text-gray-500">Invoice</span><span class="font-mono font-bold">{{ receiptInvoice.number }}</span></div>
            <div class="flex justify-between"><span class="text-gray-500">Receipt</span><span class="font-mono font-bold">{{ receiptPayment?.receipt_no || '—' }}</span></div>
            <div class="flex justify-between"><span class="text-gray-500">Patient</span><span class="font-medium">{{ patient?.name }}</span></div>
            <div class="flex justify-between"><span class="text-gray-500">Date</span><span>{{ (receiptPayment?.created_at || receiptInvoice.created_at) | date:'medium' }}</span></div>
          </div>
          <table class="w-full text-sm mb-4">
            <thead><tr class="text-left text-xs text-gray-500 border-b"><th class="py-1">Charge</th><th class="py-1 text-right">Qty</th><th class="py-1 text-right">Amount</th></tr></thead>
            <tbody>
              <tr *ngFor="let item of receiptInvoice.items" class="border-b border-gray-100">
                <td class="py-1">{{ item.description }}</td><td class="py-1 text-right">{{ item.quantity }}</td><td class="py-1 text-right font-mono">₹{{ item.amount }}</td>
              </tr>
            </tbody>
          </table>
          <div class="text-sm space-y-1 mb-4">
            <div class="flex justify-between"><span class="text-gray-500">Subtotal</span><span class="font-mono">₹{{ receiptInvoice.subtotal }}</span></div>
            <div *ngIf="receiptInvoice.discount > 0" class="flex justify-between"><span class="text-gray-500">Discount</span><span class="font-mono">−₹{{ receiptInvoice.discount }}</span></div>
            <div *ngIf="receiptInvoice.tax > 0" class="flex justify-between"><span class="text-gray-500">Tax</span><span class="font-mono">+₹{{ receiptInvoice.tax }}</span></div>
            <div class="flex justify-between font-bold text-base border-t pt-1"><span>Total</span><span class="font-mono">₹{{ receiptInvoice.total }}</span></div>
            <div *ngIf="receiptPayment" class="flex justify-between text-green-700 font-bold"><span>Paid ({{ receiptPayment.method }})</span><span class="font-mono">₹{{ receiptPayment.amount }}</span></div>
            <div class="flex justify-between text-gray-600"><span>Balance due</span><span class="font-mono">₹{{ receiptInvoice.balance?.due }}</span></div>
          </div>
          <div class="flex justify-end gap-2">
            <button type="button" (click)="showReceipt = false" data-dialog-initial class="px-4 py-2 text-sm text-gray-600 hover:bg-gray-100 rounded border">Close</button>
            <button type="button" (click)="printReceipt()" class="px-4 py-2 text-sm bg-blue-600 text-white rounded hover:bg-blue-700">Print</button>
          </div>
        </div>
      </div>
    </div>

    <!-- Lifecycle reasons: opened from the chart, not only from a receipt -->
    <app-reason-dialog
      [open]="showVisitErrorDialog"
      title="Mark visit entered-in-error"
      message="The visit stays in history with this reason. Active encounters cannot be marked."
      placeholder="Why was this visit entered in error?"
      confirmText="Mark entered-in-error"
      (decided)="onVisitErrorDecided($event)">
    </app-reason-dialog>
    <app-reason-dialog
      [open]="showRxChangeDialog"
      title="Change a finished prescription"
      message="The current order is cancelled and a new version is issued under your name. The old version stays in the record."
      placeholder="Why is the prescription changing?"
      confirmText="Issue new version"
      (decided)="onRxChangeDecided($event)">
    </app-reason-dialog>
    <app-reason-dialog
      [open]="showRxCancelDialog"
      title="Cancel prescription"
      message="The order stays in the record as cancelled, and its medicines stop showing as current."
      placeholder="Why is this prescription cancelled?"
      confirmText="Cancel prescription"
      (decided)="onRxCancelDecided($event)">
    </app-reason-dialog>

    <!-- Typed medicines are never replaced without asking -->
    <div *ngIf="rxChoice" appDialog (appDialogClose)="decideRx('keep')" role="alertdialog" aria-labelledby="rx-choice-title" aria-describedby="rx-choice-text"
         class="fixed inset-0 z-[110] flex items-center justify-center bg-black/50 p-4">
      <div class="w-full max-w-md rounded-lg border border-gray-200 bg-white p-5 shadow-xl" data-testid="rx-choice">
        <h2 id="rx-choice-title" class="text-lg font-bold text-gray-800">{{ 'Medicines already typed' | t }}</h2>
        <p id="rx-choice-text" class="mt-2 text-sm text-gray-600">{{ 'Add the new medicines to the ones you typed, or replace yours?' | t }}</p>
        <dl class="mt-3 space-y-2 text-sm">
          <div><dt class="font-semibold text-gray-700">{{ 'Typed' | t }}</dt><dd class="text-gray-600">{{ medicineNames(rxChoice.typed) }}</dd></div>
          <div><dt class="font-semibold text-gray-700">{{ 'New' | t }}</dt><dd class="text-gray-600">{{ medicineNames(rxChoice.incoming) }}</dd></div>
        </dl>
        <div class="mt-5 flex flex-col gap-2 md:flex-row md:flex-wrap md:justify-end">
          <button type="button" #keepRxButton (click)="decideRx('keep')" class="min-h-11 md:min-h-0 rounded-md border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50">{{ 'Keep mine' | t }}</button>
          <button type="button" (click)="decideRx('replace')" class="min-h-11 md:min-h-0 rounded-md border border-red-200 bg-white px-4 py-2 text-sm font-medium text-red-700 hover:bg-red-50">{{ 'Replace mine' | t }}</button>
          <button type="button" (click)="decideRx('add')" class="min-h-11 md:min-h-0 rounded-md bg-primary px-4 py-2 text-sm font-bold text-white hover:brightness-90">{{ 'Add to mine' | t }}</button>
        </div>
      </div>
    </div>
  `,
  styles: [`
    @media print {
      body * { visibility: hidden; }
      .print-scope-receipt, .print-scope-receipt * { visibility: visible; }
      .print-scope-receipt { position: absolute !important; inset: 0 !important; background: white !important; }
    }
  `]
})
export class VisitComponent implements OnInit, OnDestroy {
  private readonly unsavedWork = inject(UnsavedWorkService, { optional: true });
  private unregisterUnsaved?: () => void;
  // The chart as last loaded or saved. Null until a chart is on screen.
  private savedDraft: string | null = null;
  savedAt: Date | null = null;
  private saving = false;
  private saveFailed = false;
  leavePrompt: { canSave: boolean; answer: Promise<boolean>; resolve: (leave: boolean) => void } | null = null;
  private afterOverride: ((saved: boolean) => void) | null = null;
  @ViewChild(PrescriptionComponent) prescriptionTable?: PrescriptionComponent;
  @ViewChild('stayButton') set stayButton(button: ElementRef<HTMLButtonElement> | undefined) {
    button?.nativeElement.focus();
  }
  @ViewChild('chartScroll') chartScroll?: ElementRef<HTMLElement>;
  @ViewChild('patientHeading') patientHeading?: ElementRef<HTMLElement>;
  private readonly i18n = inject(I18nService, { optional: true });
  // The past visits list and the plain-page layout are for wider screens;
  // phones keep the history drawer as it was.
  wideScreen = VisitComponent.matchesWide();
  private readonly visitToggles = new Map<number, boolean>();
  readonly listLimit = 6;
  readonly expandedLists = new Set<string>();
  // Set once Finish & Print has closed the visit, until the doctor moves on.
  finished: { visitId: number; print: 'printing' | 'done' | 'failed' } | null = null;
  private nextButton?: HTMLButtonElement;
  @ViewChild('nextPatientButton') set nextPatientButton(button: ElementRef<HTMLButtonElement> | undefined) {
    this.nextButton = button?.nativeElement;
  }
  tokenNo: number | null = null;
  showMoreActions = false;
  announcement = '';
  // Patient and encounter the screen last showed, to notice a handover.
  private shownConsultation: string | null = null;
  patientId!: number;
  patient: any;
  history: Visit[] = [];
  visitForm: FormGroup;
  editingVisitId: number | null = null;
  encounterId: number | null = null;
  isConsulting = false;
  activeEncounterReadOnly = false;
  consultationLoadError: string | null = null;
  actionInFlight = false;
  chartWritable = false;
  private consultationStartPending = false;
  private startRequestId: string | null = null;
  private nextStartRequestId: string | null = null;
  currentUser: any;
  get canBill(): boolean {
    return ['admin', 'doctor', 'receptionist'].includes(this.currentUser?.role);
  }

  // Billing ledger (visit chart)
  invoices: any[] = [];
  billingLoading = false;
  clinicName = '';
  newChargeItems: { description: string; quantity: number | null; rate: number | null }[] = [];
  newChargeDiscount: number | null = null;
  newChargeTax: number | null = null;
  payForm: { [invoiceId: number]: { amount: number | null; method: string; reference: string } } = {};
  refundForm: { paymentId: number | null; amount: number | null; reason: string } = { paymentId: null, amount: null, reason: '' };
  voidReason: { [invoiceId: number]: string } = {};
  receiptPayment: any = null;
  receiptInvoice: any = null;
  receiptReprint = false;
  showReceipt = false;
  /** The reading shown on the chart: this visit's, else the patient's latest. */
  patientVitals: any;
  /** This visit's own reading. Only it can be amended or written into the notes. */
  visitVitals: any = null;
  private latestVitals: any = null;
  editingVisitDate: string | null = null;
  showMobileHistory = false;
  showVitalsModal = false;

  // Clinical Safety Context & Allergy Conflict Modal
  patientSafetyContext: any = null;
  showAllergyOverrideModal = false;
  activeAllergyConflicts: Array<{ medicine: string; substance: string; criticality: string; reaction?: string }> = [];
  overrideReasonInput = '';
  pendingActionAfterOverride: (() => Promise<boolean>) | null = null;
  // Outer workflow (navigation / next-patient advance) deferred while the
  // override modal is open. completeConsult resolves false immediately on
  // conflict, so the caller stashes its post-completion step here and the
  // confirm handler replays it after the deferred completion succeeds.
  private pendingFlowAfterOverride: (() => void) | null = null;
  // JSON snapshot of the prescription lines a recorded override rationale was
  // given for; used to detect stale rationales after later edits.
  private overriddenPrescriptionJson: string | null = null;

  currentPrescription: any[] = [];
  // Prescription orders (#20) of the visit being viewed or edited, newest first.
  visitOrders: any[] = [];
  // Lines the edited visit had when opened, to tell a correction from a save.
  private editingOriginalPrescription: any[] = [];
  showRxChangeDialog = false;
  showRxCancelDialog = false;
  private conditionPresetGeneration = 0;
  // Medicines waiting for the doctor to say: add to the typed ones, or replace.
  rxChoice: { typed: any[]; incoming: any[] } | null = null;
  @ViewChild('keepRxButton') set keepRxButton(button: ElementRef<HTMLButtonElement> | undefined) {
    button?.nativeElement.focus();
  }
  // The finished visit being corrected, so saving shows it again.
  private correctingVisitId: number | null = null;
  // Set while "Save and leave" waits for the reason of a prescription change.
  private afterRxChange: ((saved: boolean) => void) | null = null;
  viewMode = false;
  viewVisitId: number | null = null;
  viewedVisit: Visit | null = null;

  constructor(
    private route: ActivatedRoute,
    private router: Router,
    private fb: FormBuilder,
    private ngZone: NgZone,
    private pdfService: PdfService,
    private dataService: DataService,
    private authService: AuthService,
    private doctorPick?: DoctorPickService,
    private dialogService?: DialogService,
    private toastService?: ToastService
  ) {
    const nav = this.router.getCurrentNavigation();
    const state = nav?.extras?.state || {};
    if (state['isConsulting']) {
      this.isConsulting = true;
    }
    if (state['encounterId']) {
      this.encounterId = Number(state['encounterId']);
    }
    this.applyViewIntent(state);

    this.visitForm = this.fb.group({
      symptoms: [''],
      examination_notes: [''],
      diagnosis: [''],
      diagnosis_type: [''],
      prescription: [[]],
      amount_paid: [0],
      allergy_override_reason: [''],
      follow_up_date: [''],
      investigations: [[]]
    });
  }

  readonly labTests = LAB_TESTS;

  selectedInvestigations(): { code: string; name: string; status?: string }[] {
    return this.visitForm?.get('investigations')?.value || [];
  }

  availableInvestigations() {
    const chosen = new Set(this.selectedInvestigations().map((t) => t.code));
    return this.labTests.filter((t) => !chosen.has(t.code));
  }

  addInvestigation(code: string) {
    const test = this.labTests.find((t) => t.code === code);
    if (!test || !this.canEditChart) return;
    this.visitForm.patchValue({ investigations: [...this.selectedInvestigations(), { code: test.code, name: test.name }] });
  }

  removeInvestigation(code: string) {
    if (!this.canEditChart) return;
    this.visitForm.patchValue({ investigations: this.selectedInvestigations().filter((t) => t.code !== code) });
  }

  readonly followUpPresets = [
    { label: '3 days', days: 3 },
    { label: '1 week', days: 7 },
    { label: '2 weeks', days: 14 },
    { label: '1 month', days: 30 }
  ];

  get todayISO(): string {
    return localDateISO();
  }

  followUpDateIn(days: number): string {
    const d = new Date();
    d.setDate(d.getDate() + days);
    return localDateISO(d);
  }

  setFollowUpIn(days: number) {
    if (!this.canEditChart) return;
    this.visitForm.patchValue({ follow_up_date: this.followUpDateIn(days) });
  }

  ngOnInit() {
    this.currentUser = this.authService.getUser();
    this.unregisterUnsaved = this.unsavedWork?.register(() => this.confirmLeave());
    combineLatest([this.route.params, this.route.queryParams]).subscribe(([params, queryParams]) => {
      this.patientId = +params['id'];
      this.applyViewIntent(queryParams);
      this.loadData();
    });
  }

  ngOnDestroy() {
    this.unregisterUnsaved?.();
  }

  // -- Unsaved changes ----------------------------------------------
  get hasUnsavedChanges(): boolean {
    return this.savedDraft !== null && draftSnapshot(this.visitForm.value) !== this.savedDraft;
  }

  get saveStatus(): 'saving' | 'failed' | 'unsaved' | 'saved' | null {
    if (this.saving) return 'saving';
    if (this.hasUnsavedChanges) return this.saveFailed ? 'failed' : 'unsaved';
    return this.savedAt ? 'saved' : null;
  }

  /** What is on screen now is what is stored, or what the doctor chose to drop. */
  private markClean(snapshot = draftSnapshot(this.visitForm.value)): void {
    this.savedDraft = snapshot;
    this.saveFailed = false;
  }

  /** Resolves true when it is safe to replace or remove what is on screen. */
  confirmLeave(): Promise<boolean> {
    if (!this.hasUnsavedChanges) return Promise.resolve(true);
    if (this.leavePrompt) return this.leavePrompt.answer;
    let resolve!: (leave: boolean) => void;
    const answer = new Promise<boolean>((done) => { resolve = done; });
    this.leavePrompt = { canSave: !!this.authService.getUser() && this.canEditChart, answer, resolve };
    return answer;
  }

  async decideLeave(choice: 'stay' | 'save' | 'discard'): Promise<void> {
    const prompt = this.leavePrompt;
    if (!prompt) return;
    this.leavePrompt = null;
    if (choice === 'discard') this.markClean();
    // Leaving: the corrected visit is not reopened behind the doctor's back.
    if (choice === 'save') this.correctingVisitId = null;
    const leave = choice === 'save' ? await this.saveBeforeLeaving() : choice === 'discard';
    this.ngZone.run(() => prompt.resolve(leave));
  }

  /** The normal save, waiting for the allergy alert when it opens one. */
  private async saveBeforeLeaving(): Promise<boolean> {
    let saved = await this.saveVisit();
    if (!saved && this.showAllergyOverrideModal) {
      saved = await new Promise<boolean>((done) => { this.afterOverride = done; });
    }
    if (!saved && this.showRxChangeDialog) {
      saved = await new Promise<boolean>((done) => { this.afterRxChange = done; });
    }
    if (!saved) this.saveFailed = true;
    return saved;
  }

  private static matchesWide(): boolean {
    return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      && window.matchMedia('(min-width: 768px)').matches;
  }

  @HostListener('window:resize')
  onResize(): void {
    this.wideScreen = VisitComponent.matchesWide();
  }

  // -- Past visits ----------------------------------------------------
  trackVisit(_: number, visit: Visit): number {
    return visit.id;
  }

  /** The last visit starts open; any number can be open at once. */
  isVisitOpen(visit: Visit, index: number): boolean {
    return this.visitToggles.get(visit.id) ?? index === 0;
  }

  toggleVisit(visit: Visit, index: number): void {
    this.visitToggles.set(visit.id, !this.isVisitOpen(visit, index));
  }

  medicineLine(line: any): string {
    const refills = Number(line.refills) > 0 ? `Refills: ${line.refills}` : '';
    return [
      [formatRxMedicineName(line), line.dosage].filter(Boolean).join(' '),
      line.form, line.route, line.frequency, line.duration, line.instruction || line.instructions, refills
    ].filter(Boolean).join(', ');
  }

  canCopyVisit(visit: Visit): boolean {
    return this.canEditChart && visit.id !== this.editingVisitId
      && (!!visit.diagnosis || !!visit.prescription?.length);
  }

  /** Opening a visit in the chart, to view or edit it, outside a consultation. */
  canOpenVisit(visit: Visit): boolean {
    if (visit.id === this.editingVisitId || visit.id === this.viewedVisit?.id) return false;
    return this.isViewMode || !(this.isConsulting || this.encounterId || this.activeEncounterReadOnly);
  }

  get problemList(): string[] {
    return (this.patientSafetyContext?.active_conditions || []).map((c: any) => c.condition_name);
  }

  get medicationList(): string[] {
    return (this.patientSafetyContext?.active_medications || [])
      .map((m: any) => [m.medicine_name, m.dosage].filter(Boolean).join(' '));
  }

  shownList(items: string[], list: string): string {
    if (this.expandedLists.has(list) || items.length <= this.listLimit) return items.join(', ');
    return `${items.slice(0, this.listLimit).join(', ')} +${items.length - this.listLimit}`;
  }

  toggleList(list: string): void {
    if (!this.expandedLists.delete(list)) this.expandedLists.add(list);
  }

  allergyRisk(allergy: any): '' | 'high risk' | 'low risk' {
    if (allergy.criticality === 'high' || allergy.severity === 'severe' || allergy.severity === 'life-threatening') return 'high risk';
    return allergy.criticality === 'low' ? 'low risk' : '';
  }

  @HostListener('window:beforeunload', ['$event'])
  warnBeforeUnload(event: BeforeUnloadEvent): void {
    if (!this.hasUnsavedChanges) return;
    event.preventDefault();
    event.returnValue = '';
  }

  async openPastVisit(visit: any): Promise<void> {
    // editVisit ignores the click while a consultation is open.
    const switches = this.isViewMode || !(this.isConsulting || this.encounterId || this.activeEncounterReadOnly);
    if (switches && !(await this.confirmLeave())) return;
    this.editVisit(visit);
  }

  async startNewVisit(): Promise<void> {
    if (await this.confirmLeave()) this.resetForm();
  }

  get isViewMode(): boolean {
    return this.viewMode && !this.isLiveConsultation;
  }

  get isLiveConsultation(): boolean {
    return this.chartWritable && this.isConsulting && this.encounterId != null && !this.activeEncounterReadOnly;
  }

  get allergySubstances(): string {
    return (this.patientSafetyContext?.active_allergies || []).map((a: any) => a.substance).join(', ');
  }

  get headerTitle(): string {
    if (this.isViewMode) return 'View Visit';
    if (this.editingVisitId) return 'Editing Past Visit';
    if (this.isLiveConsultation) return 'Current Consultation';
    return 'Visit';
  }

  get canEditChart(): boolean {
    return this.chartWritable && !this.activeEncounterReadOnly && (this.isConsulting || this.editingVisitId != null);
  }

  // Admins consult as scribes: the encounter is attributed to them (author_id)
  // while clinical responsibility stays with a licensed doctor (doctor_id),
  // preserving practitioner provenance and the license snapshot.
  // Returns undefined for non-admins (no doctorId needed), the pick when
  // resolved, or null when the admin cancelled or none exists (abort).
  private async resolveResponsibleDoctorId(): Promise<{ doctorId: number; attributionReason: string } | null | undefined> {
    if (this.currentUser?.role !== 'admin') return undefined;
    const doctors = await this.dataService.invoke<any[]>('getDoctors').catch(() => []);
    if (!doctors || doctors.length === 0) {
      await this.dialogService?.open({
        title: 'No responsible doctor',
        message: 'No active doctor on file. An admin consultation needs a licensed practitioner attached.',
        type: 'warning'
      });
      return null;
    }
    if (doctors.length === 1 || !this.doctorPick) {
      const id = doctors[0]?.id ?? null;
      return id == null ? null : { doctorId: id, attributionReason: SOLE_PRACTITIONER_REASON };
    }
    const picked = await this.doctorPick.request(doctors);
    return picked == null ? null : { doctorId: picked.id, attributionReason: picked.reason };
  }

  private setChartWritable(writable: boolean) {
    this.chartWritable = writable;
    if (writable) {
      this.visitForm.enable();
    } else {
      this.visitForm.disable();
    }
  }

  editVisit(visit: any) {
    // Historical editing and active completion are deliberately separate modes.
    if (this.isViewMode) {
      this.viewVisitId = visit.id;
      this.savedAt = null;
      this.patchVisitSnapshot(visit);
      this.setChartWritable(false);
      this.showMobileHistory = false;
      return;
    }
    if (this.isConsulting || this.encounterId || this.activeEncounterReadOnly) return;
    this.dropPendingMedicines();
    // Charges typed for one visit must never be billed on another.
    if (this.editingVisitId !== visit.id) this.newChargeItems = [];
    this.editingVisitId = visit.id;
    this.showVitalsOf(visit);
    this.editingOriginalPrescription = visit.prescription || [];
    void this.loadVisitOrders(visit.id);
    this.visitForm.patchValue({
      symptoms: visit.symptoms,
      examination_notes: visit.examination_notes,
      diagnosis: visit.diagnosis,
      diagnosis_type: visit.diagnosis_type,
      amount_paid: visit.amount_paid,
      // Every field, so nothing of the visit shown before is saved on this one.
      allergy_override_reason: visit.allergy_override_reason || '',
      follow_up_date: visit.follow_up_date || '',
      investigations: visit.investigations || []
    });
    this.rememberStoredOverride(visit.allergy_override_reason, visit.prescription);
    void this.loadInvoices();

    if (visit.prescription && visit.prescription.length > 0) {
      this.currentPrescription = visit.prescription;
      this.visitForm.patchValue({ prescription: visit.prescription });
    } else {
      this.currentPrescription = [];
      this.visitForm.patchValue({ prescription: [] });
    }
    this.setChartWritable(true);
    this.savedAt = null;
    this.markClean();

    // On mobile, close drawer after selection
    this.showMobileHistory = false;
  }

  get canCorrectVisit(): boolean {
    return this.isViewMode && !!this.viewedVisit && ['doctor', 'admin'].includes(this.currentUser?.role)
      && !['entered-in-error', 'cancelled'].includes((this.viewedVisit as any).status);
  }

  /** From viewing a finished visit to the usual Update Record flow. */
  correctVisit(): void {
    const visit = this.viewedVisit;
    if (!visit || !this.canCorrectVisit) return;
    this.viewMode = false;
    this.viewedVisit = null;
    this.editVisit(visit);
    this.correctingVisitId = visit.id ?? null;
  }

  /** A finished visit shows what was measured at that visit, not what was measured last. */
  private showVitalsOf(visit: any): void {
    this.visitVitals = visit.vitals || null;
    this.patientVitals = this.visitVitals;
    this.editingVisitDate = visit.date || null;
  }

  resetForm() {
    this.dropPendingMedicines();
    if (this.editingVisitId != null) {
      this.visitVitals = null;
      this.patientVitals = this.latestVitals;
    }
    this.correctingVisitId = null;
    this.editingVisitId = null;
    this.newChargeItems = [];
    this.editingOriginalPrescription = [];
    this.visitOrders = [];
    this.visitForm.reset({ amount_paid: 0, prescription: [] });
    this.currentPrescription = [];
    this.savedAt = null;
    this.markClean();
    if (!this.isConsulting || this.activeEncounterReadOnly) {
      this.setChartWritable(false);
    }
  }

  // -- Billing ledger -------------------------------------------------
  get billingVisitId(): number | null {
    return this.editingVisitId ?? this.viewedVisit?.id ?? null;
  }

  async loadInvoices(): Promise<void> {
    if (!this.billingVisitId || !this.canBill) {
      this.invoices = [];
      return;
    }
    this.billingLoading = true;
    try {
      const [rows, settings] = await Promise.all([
        this.dataService.invoke<any[]>('getVisitInvoices', this.billingVisitId),
        this.dataService.invoke<any>('getPublicSettings').catch(() => null)
      ]);
      this.ngZone.run(() => {
        this.invoices = rows || [];
        if (settings?.clinic_name) this.clinicName = settings.clinic_name;
        this.billingLoading = false;
      });
    } catch (e) {
      console.error(e);
      this.ngZone.run(() => { this.billingLoading = false; });
    }
  }

  addChargeLine(): void {
    this.newChargeItems.push({ description: '', quantity: 1, rate: null });
  }

  removeChargeLine(index: number): void {
    this.newChargeItems.splice(index, 1);
  }

  async createInvoice(): Promise<void> {
    if (!this.billingVisitId || this.billingLoading) return;
    const items = this.newChargeItems
      .filter((l) => l.description.trim())
      .map((l) => ({ description: l.description.trim(), quantity: Number(l.quantity) || 1, rate: Number(l.rate) || 0 }));
    if (items.length === 0) return;
    if (this.newChargeItems.some((l) => !l.description.trim() && Number(l.rate) > 0)) {
      await this.dialogService?.open({
        title: 'Invoice not created',
        message: 'A charge line has a rate but no description. Describe it or remove it.',
        type: 'error'
      });
      return;
    }
    try {
      await this.dataService.invoke('createInvoice', {
        visitId: this.billingVisitId,
        items,
        discount: 0,
        tax: 0
      });
      this.ngZone.run(() => {
        this.newChargeItems = [];
        this.newChargeDiscount = null;
        this.newChargeTax = null;
      });
      this.toastService?.success('Invoice created.', 'Billing');
      await this.loadInvoices();
    } catch (e) {
      await this.dialogService?.open({
        title: 'Invoice failed',
        message: e instanceof Error ? e.message : 'Could not create the invoice.',
        type: 'error'
      });
    }
  }

  payFormFor(invoiceId: number): { amount: number | null; method: string; reference: string } {
    return this.payForm[invoiceId] ?? (this.payForm[invoiceId] = { amount: null, method: 'cash', reference: '' });
  }

  async recordPayment(invoice: any): Promise<void> {
    const form = this.payFormFor(invoice.id);
    if (form.amount == null || Number(form.amount) <= 0 || this.billingLoading) return;
    this.billingLoading = true;
    try {
      const payment: any = await this.dataService.invoke('recordPayment', {
        invoiceId: invoice.id,
        amount: Number(form.amount),
        method: form.method,
        reference: form.reference.trim(),
        clientKey: crypto.randomUUID()
      });
      this.ngZone.run(() => { this.payForm[invoice.id] = { amount: null, method: 'cash', reference: '' }; });
      this.toastService?.success(`Payment recorded (${payment.receipt_no}).`, 'Billing');
      await this.loadInvoices();
    } catch (e) {
      await this.dialogService?.open({
        title: 'Payment failed',
        message: e instanceof Error ? e.message : 'Could not record the payment.',
        type: 'error'
      });
    } finally {
      this.ngZone.run(() => { this.billingLoading = false; });
    }
  }

  async refundPayment(payment: any): Promise<void> {
    if (this.refundForm.paymentId !== payment.id) {
      this.refundForm = { paymentId: payment.id, amount: payment.amount, reason: '' };
      return;
    }
    if (!this.refundForm.reason.trim()) return;
    try {
      await this.dataService.invoke('refundPayment', {
        paymentId: payment.id,
        amount: this.refundForm.amount ?? undefined,
        reason: this.refundForm.reason.trim()
      });
      this.ngZone.run(() => {
        this.refundForm = { paymentId: null, amount: null, reason: '' };
      });
      this.toastService?.success('Refund recorded.', 'Billing');
      await this.loadInvoices();
    } catch (e) {
      await this.dialogService?.open({
        title: 'Refund failed',
        message: e instanceof Error ? e.message : 'Could not record the refund.',
        type: 'error'
      });
    }
  }

  async voidInvoice(invoice: any): Promise<void> {
    const reason = (this.voidReason[invoice.id] || '').trim();
    if (!reason) return;
    const confirmed = await this.dialogService?.open({
      title: `Void invoice ${invoice.number}?`,
      message: 'The invoice stays in history marked voided. Reverse or refund payments first.',
      type: 'confirm',
      confirmText: 'Void invoice',
      cancelText: 'Keep'
    });
    if (!confirmed) return;
    try {
      await this.dataService.invoke('voidInvoice', { invoiceId: invoice.id, reason });
      this.toastService?.success('Invoice voided.', 'Billing');
      await this.loadInvoices();
    } catch (e) {
      await this.dialogService?.open({
        title: 'Void failed',
        message: e instanceof Error ? e.message : 'Could not void the invoice.',
        type: 'error'
      });
    }
  }

  openReceipt(invoice: any, payment: any, reprint: boolean): void {
    this.receiptInvoice = invoice;
    this.receiptPayment = payment;
    this.receiptReprint = reprint;
    this.showReceipt = true;
  }

  printReceipt(): void {
    window.print();
  }

  hasManualChargeLines(): boolean {
    return this.newChargeItems.some((l) => l.description.trim().length > 0);
  }

  isRefunding(invoice: any): boolean {
    if (!this.refundForm.paymentId || !invoice?.payments) return false;
    return invoice.payments.some((p: any) => p.id === this.refundForm.paymentId);
  }

  refundingPayment(invoice: any): any {
    return invoice?.payments?.find((p: any) => p.id === this.refundForm.paymentId) ?? null;
  }

  async loadData() {
    await this.loadConsultation();
    await this.onConsultationShown();
  }

  private async loadConsultation() {
    this.consultationLoadError = null;
    if (this.patient?.id != null && Number(this.patient.id) !== this.patientId) this.clearPatient();
    try {
      this.setChartWritable(false);
      if (this.viewMode) {
        await this.loadFinishedVisitView();
        return;
      }
      let activeEncounterReadDenied = false;
      const activeEncounterRequest = this.dataService.invoke<any>('getActiveConsultation', this.patientId)
        .catch(error => {
          if (this.isAuthorizationError(error)) {
            activeEncounterReadDenied = true;
            return null;
          }
          throw error;
        });
      const [visits, p, vitals, activeEncounter, safetyContext] = await Promise.all([
        this.dataService.invoke<any[]>('getVisits', this.patientId),
        this.dataService.invoke<any>('getPatientById', this.patientId),
        this.dataService.invoke<any>('getVitals', this.patientId),
        activeEncounterRequest,
        this.dataService.invoke<any>('getPatientSafetyContext', this.patientId).catch(() => null)
      ]);
      let resumedEncounter: any = null;
      let resumedVitals: any = null;
      let resumeDenied = false;
      if (activeEncounter) {
        try {
          resumedEncounter = await this.dataService.invoke<any>('resumeConsultation', { encounterId: activeEncounter.id });
          resumedVitals = await this.dataService.invoke<any>('getEncounterVitals', activeEncounter.id).catch(() => null);
        } catch (e) {
          resumeDenied = this.isAuthorizationError(e);
          if (!resumeDenied) {
            this.consultationLoadError = 'Could not resume this consultation. Retry when the connection is available.';
          }
          console.warn(resumeDenied ? 'Active encounter is read-only for this user' : 'Could not resume active encounter', e);
        }
      }

      this.ngZone.run(() => {
        this.patient = p;
        this.history = visits.filter((visit: any) => visit.status !== 'in-progress');
        this.latestVitals = vitals;
        this.visitVitals = resumedVitals || null;
        this.patientVitals = resumedVitals || vitals;
        this.patientSafetyContext = safetyContext;

        if (resumedEncounter) {
          this.consultationStartPending = false;
          this.startRequestId = null;
          this.activeEncounterReadOnly = false;
          this.encounterId = resumedEncounter.id;
          this.isConsulting = true;
          this.editingVisitId = null;
          this.patchEncounter(resumedEncounter);
        } else if ((activeEncounter && resumeDenied) || activeEncounterReadDenied) {
          this.activeEncounterReadOnly = true;
          this.encounterId = null;
          this.isConsulting = false;
          this.editingVisitId = null;
        } else if (activeEncounter && this.consultationLoadError) {
          this.activeEncounterReadOnly = false;
          this.encounterId = null;
          this.isConsulting = false;
          this.editingVisitId = null;
        } else {
          this.activeEncounterReadOnly = false;
        }

        // Enable only after the exact linked queue entry has been reclaimed.
        if (resumedEncounter) {
          this.setChartWritable(true);

          // Today's vitals go into an empty Objective; an earlier visit's never do.
          if (this.visitVitals && !this.visitForm.get('examination_notes')?.value) {
            const formatted = this.formatVitalsObjective(this.visitVitals);
            if (formatted) {
              this.visitForm.patchValue({ examination_notes: formatted });
            }
          }
          // Prefills are not the doctor's changes.
          this.markClean();
        }
      });

      if (this.isConsulting && !activeEncounter && !activeEncounterReadDenied) {
        const queue = await this.dataService.invoke<any[]>('getQueue');
        const queueEntry = queue.find(item => item.patient_id === this.patientId && item.status === 'waiting');
        if (!queueEntry) throw new Error('Patient does not have a waiting queue entry');
        this.startRequestId ||= newRequestId();
        const attending = await this.resolveResponsibleDoctorId();
        if (this.currentUser?.role === 'admin' && attending == null) {
          this.consultationStartPending = false;
          this.isConsulting = false;
          this.setChartWritable(false);
          return;
        }
        const encounter = await this.dataService.invoke<any>('beginConsultation', {
          patientId: this.patientId,
          queueEntryId: queueEntry.id,
          startRequestId: this.startRequestId,
          ...(attending ? { doctorId: attending.doctorId, attributionReason: attending.attributionReason } : {})
        });
        this.consultationStartPending = false;
        this.startRequestId = null;

        let linkedVitals: any = null;
        try {
          linkedVitals = await this.dataService.invoke<any>('getEncounterVitals', encounter.id);
        } catch { }

        this.ngZone.run(() => {
          this.encounterId = encounter.id;
          if (linkedVitals) {
            this.patientVitals = linkedVitals;
            this.visitVitals = linkedVitals;
          }
          this.patchEncounter(encounter);
          this.setChartWritable(true);
          this.markClean();
        });
      } else if (!resumedEncounter && !this.editingVisitId) {
        this.setChartWritable(false);
      }
    } catch (e) {
      console.error(e);
      this.ngZone.run(() => {
        if (this.isConsulting && !this.encounterId) {
          this.consultationStartPending = true;
          this.isConsulting = false;
          this.consultationLoadError = 'Could not start this consultation. Open the patient from the queue or retry.';
        } else {
          this.consultationLoadError = 'Could not load the consultation. Retry when the connection is available.';
        }
        this.setChartWritable(false);
      });
    }
  }

  /** Nothing of the previous patient stays on screen while the next one loads. */
  private clearPatient(): void {
    this.dropPendingMedicines();
    this.visitToggles.clear();
    this.expandedLists.clear();
    this.finished = null;
    this.correctingVisitId = null;
    this.editingVisitId = null;
    this.editingOriginalPrescription = [];
    this.visitForm.reset({ amount_paid: 0, prescription: [] });
    this.currentPrescription = [];
    this.patient = null;
    this.history = [];
    this.patientVitals = null;
    this.visitVitals = null;
    this.latestVitals = null;
    this.patientSafetyContext = null;
    this.viewedVisit = null;
    this.sourceBooking = null;
    this.tokenNo = null;
    this.invoices = [];
    this.visitOrders = [];
    this.newChargeItems = [];
    this.savedDraft = null;
    this.savedAt = null;
    this.saveFailed = false;
  }

  /**
   * After a load: fetch the queue token and, when the patient or encounter
   * changed (Finish & Next), start the doctor at the top of the new chart.
   */
  private async onConsultationShown(): Promise<void> {
    const key = `${this.patientId}:${this.encounterId ?? ''}`;
    const changed = this.shownConsultation !== null && this.shownConsultation !== key;
    this.shownConsultation = key;
    if (changed) {
      this.showMoreActions = false;
      this.showMobileHistory = false;
      this.announcement = '';
      // After Angular has drawn the new patient.
      setTimeout(() => {
        this.chartScroll?.nativeElement.scrollTo?.({ top: 0 });
        this.patientHeading?.nativeElement.focus();
        if (this.patient?.name) {
          const text = 'Now consulting {name}';
          this.announcement = this.i18n?.t(text, { name: this.patient.name }) ?? text.replace('{name}', this.patient.name);
        }
      });
    }
    await this.loadToken();
  }

  private async loadToken(): Promise<void> {
    const encounterId = this.encounterId;
    if (!encounterId) {
      this.tokenNo = null;
      return;
    }
    try {
      const queue = await this.dataService.invoke<any[]>('getQueue');
      const entry = (queue || []).find((item) => item.active_encounter_id === encounterId);
      this.ngZone.run(() => {
        if (this.encounterId === encounterId) this.tokenNo = entry?.token_no ?? null;
      });
    } catch {
      this.tokenNo = null;
    }
  }

  retryConsultationLoad(): Promise<void> {
    if (this.consultationStartPending) this.isConsulting = true;
    return this.loadData();
  }

  updatePrescription(items: any[]) {
    if (!this.canEditChart) return;
    // The allergy check reads these lines, so they follow every edit.
    this.currentPrescription = items;
    this.visitForm.patchValue({ prescription: items });
    this.invalidateStaleOverride(items);
  }

  // A recorded override rationale belongs to the exact prescription lines it
  // was given for. If the lines change afterwards, the rationale is stale and
  // must not silently cover the new conflict: clear it so the next save
  // re-runs the allergy check and the modal when still conflicting.
  private invalidateStaleOverride(nextItems: any[]): void {
    const reason = this.visitForm.value?.allergy_override_reason;
    if (typeof reason === 'string' && reason.trim() && this.overriddenPrescriptionJson != null
        && JSON.stringify(nextItems || []) !== this.overriddenPrescriptionJson) {
      this.visitForm.patchValue({ allergy_override_reason: '' });
      if (this.visitForm.value) this.visitForm.value.allergy_override_reason = '';
      this.overriddenPrescriptionJson = null;
    }
  }

  searchConditions = (query: string) => this.dataService.invoke('searchConditions', query);

  createCondition = (name: string) => this.dataService.invoke('createCondition', { name });

  onDiagnosisTyped(name: string) {
    if (!this.canEditChart) return;
    this.conditionPresetGeneration += 1;
    this.visitForm.patchValue({ diagnosis: name });
    this.visitForm.get('diagnosis')?.markAsDirty?.();
  }

  async onConditionPicked(hit: { id: number; name: string }) {
    if (!this.canEditChart) return;
    this.visitForm.patchValue({ diagnosis: hit.name });
    const generation = ++this.conditionPresetGeneration;
    try {
      const presets = await this.dataService.invoke<any[]>('getConditionMedPresets', hit.id);
      if (generation !== this.conditionPresetGeneration || !this.canEditChart) return;
      // The answer can arrive outside Angular (IPC), and may open a dialog.
      if (presets && presets.length > 0) this.ngZone.run(() => this.offerMedicines(presets));
    } catch (e) {
      if (generation !== this.conditionPresetGeneration) return;
      console.warn('Could not apply condition presets', e);
    }
  }

  checkForAllergyConflicts(): Array<{ medicine: string; substance: string; criticality: string; reaction?: string }> {
    if (!this.patientSafetyContext?.active_allergies?.length) return [];
    let rxItems: any[] = [];
    if (Array.isArray(this.currentPrescription) && this.currentPrescription.length > 0) {
      rxItems = this.currentPrescription;
    } else {
      rxItems = this.visitForm.value?.prescription || this.visitForm.get?.('prescription')?.value || [];
    }
    if (!Array.isArray(rxItems) || rxItems.length === 0) return [];

    const conflicts: Array<{ medicine: string; substance: string; criticality: string; reaction?: string }> = [];
    for (const item of rxItems) {
      for (const allergy of this.patientSafetyContext.active_allergies) {
        if (medicineMatchesAllergy(item, allergy.substance)) {
          conflicts.push({
            medicine: item.medicine,
            substance: allergy.substance,
            criticality: allergy.criticality || 'low',
            reaction: allergy.reaction
          });
        }
      }
    }
    return conflicts;
  }

  private verifyAllergySafety(continuation: () => Promise<boolean>): Promise<boolean> {
    const conflicts = this.checkForAllergyConflicts();
    const rawReason = this.visitForm.value?.allergy_override_reason || this.visitForm.get?.('allergy_override_reason')?.value || '';
    const existingReason = typeof rawReason === 'string' ? rawReason.trim() : '';
    if (conflicts.length > 0 && !existingReason) {
      this.activeAllergyConflicts = conflicts;
      this.pendingActionAfterOverride = continuation;
      this.overrideReasonInput = '';
      this.showAllergyOverrideModal = true;
      return Promise.resolve(false);
    }
    return continuation();
  }

  confirmAllergyOverride() {
    if (!this.overrideReasonInput?.trim()) return;
    const reason = this.overrideReasonInput.trim();
    this.visitForm.patchValue({ allergy_override_reason: reason });
    if (this.visitForm.value) {
      this.visitForm.value.allergy_override_reason = reason;
    }
    this.overriddenPrescriptionJson = JSON.stringify(this.visitForm.value?.prescription || []);
    this.showAllergyOverrideModal = false;
    const run = this.pendingActionAfterOverride;
    this.pendingActionAfterOverride = null;
    const resume = this.pendingFlowAfterOverride;
    this.pendingFlowAfterOverride = null;
    if (run) {
      // Start the deferred completion on this tick (callers historically
      // observe its side effects synchronously); replay the outer workflow
      // once it settles.
      let started: Promise<boolean>;
      try {
        started = Promise.resolve(run());
      } catch {
        started = Promise.resolve(false);
      }
      const waiting = this.afterOverride;
      this.afterOverride = null;
      started.then((ok) => { if (ok && resume) resume(); waiting?.(ok); }).catch(() => waiting?.(false));
    } else if (resume) {
      resume();
    }
  }

  cancelAllergyOverride() {
    this.showAllergyOverrideModal = false;
    this.pendingActionAfterOverride = null;
    this.pendingFlowAfterOverride = null;
    this.afterOverride?.(false);
    this.afterOverride = null;
  }

  async saveVisit(): Promise<boolean> {
    if (this.visitForm.invalid) {
      this.visitForm.markAllAsTouched();
      return false;
    }

    return this.verifyAllergySafety(() => this.executeSaveVisit());
  }

  private async executeSaveVisit(changeReason?: string): Promise<boolean> {
    const visitData = this.currentVisitData();

    // A changed prescription on a finished visit is a correction: check the
    // lines, then ask why before a new version is issued.
    if (this.editingVisitId && !changeReason && this.prescriptionChanged()) {
      if (!(await this.prescriptionReady())) return false;
      this.showRxChangeDialog = true;
      return false;
    }

    // Typing while the request is out stays unsaved.
    const sent = draftSnapshot(visitData);
    this.saving = true;
    try {
      if (this.editingVisitId) {
        await this.dataService.invoke('saveVisit', {
          id: this.editingVisitId,
          ...visitData,
          ...(changeReason ? { prescription_change_reason: changeReason } : {})
        });
      } else {
        if (!this.encounterId) throw new Error('No active encounter');
        await this.dataService.invoke('saveConsultationProgress', {
          encounterId: this.encounterId,
          visit: visitData
        });
      }
      this.ngZone.run(() => {
        this.saving = false;
        this.markClean(sent);
        const corrected = this.editingVisitId != null && this.editingVisitId === this.correctingVisitId
          ? this.editingVisitId : null;
        if (this.editingVisitId) {
          this.resetForm();
        }
        if (corrected != null) {
          this.viewMode = true;
          this.viewVisitId = corrected;
          void this.loadData();
        }
        this.savedAt = new Date();
        // Reload history
        this.dataService.invoke<any[]>('getVisits', this.patientId)
          .then(visits => this.history = visits.filter(visit => visit.status !== 'in-progress'));
      });
      return true;
    } catch (e) {
      console.error('Save failed', e);
      this.ngZone.run(() => {
        this.saving = false;
        this.saveFailed = true;
      });
      await this.dialogService?.open(this.editingVisitId
        ? { title: 'Update failed', message: this.errorMessage(e, 'The visit could not be updated.'), type: 'error' }
        : { title: 'Save failed', message: this.errorMessage(e, 'The visit could not be saved.'), type: 'error' });
      return false;
    }
  }

  async onRxChangeDecided(reason: string | null): Promise<void> {
    this.showRxChangeDialog = false;
    const waiting = this.afterRxChange;
    this.afterRxChange = null;
    if (!reason) {
      waiting?.(false);
      return;
    }
    const visitId = this.editingVisitId;
    const saved = await this.executeSaveVisit(reason);
    if (saved) {
      this.toastService?.success('A new version of the prescription was issued.', 'Prescription changed');
      if (visitId) void this.loadVisitOrders(visitId);
    }
    waiting?.(saved);
  }

  async onRxCancelDecided(reason: string | null): Promise<void> {
    this.showRxCancelDialog = false;
    const visitId = this.editingVisitId ?? this.viewedVisit?.id;
    if (!reason || !visitId) return;
    try {
      const orders = await this.dataService.invoke<any[]>('cancelPrescription', { visitId, reason });
      this.ngZone.run(() => {
        const wasClean = !this.hasUnsavedChanges;
        this.visitOrders = orders || [];
        this.currentPrescription = [];
        this.editingOriginalPrescription = [];
        this.visitForm.patchValue({ prescription: [] });
        if (this.viewedVisit) this.viewedVisit = { ...this.viewedVisit, prescription: [] };
        if (wasClean && this.savedDraft !== null) this.markClean();
      });
    } catch (e) {
      console.error(e);
      await this.dialogService?.open({ title: 'Error', message: this.errorMessage(e, 'The prescription could not be cancelled.'), type: 'error' });
    }
  }

  get activeOrder(): any | null {
    return this.visitOrders.find((order) => order.status === 'active') || null;
  }

  get canCancelPrescription(): boolean {
    return ['admin', 'doctor'].includes(this.currentUser?.role);
  }

  rxStatusLabel(status: string): string {
    return status === 'active' ? 'Active' : status === 'cancelled' ? 'Cancelled' : 'Entered in error';
  }

  async loadVisitOrders(visitId: number): Promise<void> {
    try {
      const orders = await this.dataService.invoke<any[]>('getVisitPrescriptions', visitId);
      this.ngZone.run(() => {
        // Ignore an answer for a visit the screen has since left.
        if ((this.editingVisitId ?? this.viewedVisit?.id) === visitId) this.visitOrders = orders || [];
      });
    } catch (e) {
      console.warn('Could not load prescription orders', e);
    }
  }

  /** True when the form's lines differ from what the edited visit stored. */
  private prescriptionChanged(): boolean {
    const lines = this.visitForm.value?.prescription || [];
    const active = this.activeOrder;
    if (active) {
      const { lines: final, issues } = finalizeRxLines(lines);
      return issues.length > 0 || !sameRxOrder(active.items || [], final);
    }
    return rxLinesKey(lines) !== rxLinesKey(this.editingOriginalPrescription);
  }

  /** What stops the form's lines from being issued, or '' when they can be. */
  private prescriptionIssues(): string {
    return formatRxIssues(finalizeRxLines(this.visitForm.value?.prescription || []).issues);
  }

  /** Every line must be complete before a prescription is issued; says what is missing. */
  private async prescriptionReady(): Promise<boolean> {
    const issues = this.prescriptionIssues();
    if (!issues) return true;
    this.prescriptionTable?.revealIssues();
    await this.dialogService?.open({ title: 'Prescription incomplete', message: issues, type: 'warning' });
    return false;
  }

  private errorMessage(e: unknown, fallback: string): string {
    const raw = e instanceof Error ? e.message : '';
    // Electron prefixes main-process errors with the channel name.
    const message = raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '').trim();
    return message && message !== 'Internal server error' ? message : fallback;
  }

  deleteVisit() {
    if (!this.editingVisitId) return;
    this.showVisitErrorDialog = true;
  }

  showVisitErrorDialog = false;

  async onVisitErrorDecided(reason: string | null): Promise<void> {
    this.showVisitErrorDialog = false;
    if (!reason || !this.editingVisitId) return;
    try {
      await this.dataService.invoke('markVisitEnteredInError', { id: this.editingVisitId, reason });
      this.ngZone.run(() => {
        this.resetForm();
        this.loadData();
      });
    } catch (e) {
      console.error(e);
      await this.dialogService?.open({
        title: 'Error',
        message: e instanceof Error ? e.message : 'The visit could not be marked entered-in-error.',
        type: 'error'
      });
    }
  }

  async printPrescription() {
    try {
      // A finished visit prints its stored order; anything else is the
      // screen, marked provisional while the consultation is open.
      if (this.editingVisitId && this.activeOrder && !this.prescriptionChanged()) {
        await this.printOrder(this.editingVisitId);
        return;
      }
      // Changed lines on a finished visit have passed no allergy check and are
      // on no record, so the paper says it is not a prescription.
      await this.generateVisitPdf({ ...this.visitForm.value, date: new Date() }, {
        provisional: this.isLiveConsultation,
        ...(this.editingVisitId != null && this.prescriptionChanged() ? { unsaved: true } : {})
      });
    } catch (e) {
      console.error('Print failed', e);
    }
  }

  async downloadVisitPdf() {
    if (!this.viewedVisit) return;
    try {
      if (this.activeOrder) {
        await this.printOrder(this.viewedVisit.id);
        return;
      }
      await this.generateVisitPdf(this.viewedVisit);
    } catch (e) {
      console.error('PDF download failed', e);
    }
  }

  private async printOrder(visitId: number) {
    const order = await this.dataService.invoke<any>('recordPrescriptionPrint', { visitId });
    await this.pdfService.generateOrderPrescription(order);
    void this.loadVisitOrders(visitId);
  }

  // --- New Logic: Finish & Next ---

  async endConsult() {
    // Just end, go to queue (Old behavior)
    if (await this.completeConsult()) {
      this.router.navigate(['/queue']);
    } else if (this.showAllergyOverrideModal) {
      this.pendingFlowAfterOverride = () => {
        this.router.navigate(['/queue']);
      };
    }
  }

  async finishAndNext() {
    if (this.actionInFlight) return;
    this.actionInFlight = true;
    try {
      if (await this.completeConsult(false)) {
        await this.advanceToNext();
      } else if (this.showAllergyOverrideModal) {
        // Completion deferred until the override is confirmed; replay the
        // advance step then (completeConsult resolves true on the retry).
        this.pendingFlowAfterOverride = () => {
          void this.advanceToNext();
        };
      }
    } catch (e) {
      console.error('Failed to start the next consultation', e);
      await this.dialogService?.open({
        title: 'Handoff failed',
        message: 'The current consultation is finished, but the next patient could not be opened. Retry to resume safely.',
        type: 'error'
      });
    } finally {
      this.actionInFlight = false;
    }
  }

  /** Finishes through the same checks as the other two, then prints the stored prescription. */
  async finishAndPrint(): Promise<void> {
    const visitId = this.encounterId;
    if (this.actionInFlight || !visitId) return;
    this.actionInFlight = true;
    try {
      if (await this.completeConsult(false)) {
        await this.printFinished(visitId);
      } else if (this.showAllergyOverrideModal) {
        this.pendingFlowAfterOverride = () => {
          void this.printFinished(visitId);
        };
      }
    } finally {
      this.actionInFlight = false;
    }
  }

  async printFinished(visitId: number): Promise<void> {
    this.ngZone.run(() => {
      this.finished = { visitId, print: 'printing' };
      this.isConsulting = false;
      this.setChartWritable(false);
    });
    let print: 'done' | 'failed' = 'done';
    try {
      // The same document as printing this finished visit from the Visits page.
      const orders = await this.dataService.invoke<any[]>('getVisitPrescriptions', visitId);
      if ((orders || []).some((order) => order.status === 'active')) {
        await this.printOrder(visitId);
      } else {
        const visits = await this.dataService.invoke<any[]>('getVisits', this.patientId);
        const visit = (visits || []).find((item) => Number(item.id) === Number(visitId));
        if (!visit) throw new Error('The finished visit could not be read.');
        await this.generateVisitPdf(visit);
      }
    } catch (e) {
      console.error('Print failed', e);
      print = 'failed';
    }
    this.ngZone.run(() => {
      if (this.finished?.visitId === visitId) this.finished = { visitId, print };
    });
    // It can take the focus only now that printing has ended.
    setTimeout(() => this.nextButton?.focus());
  }

  async leaveFinished(to: 'next' | 'queue'): Promise<void> {
    if (!this.finished || this.actionInFlight) return;
    this.finished = null;
    if (to === 'queue') {
      await this.router.navigate(['/queue']);
      return;
    }
    this.actionInFlight = true;
    try {
      await this.advanceToNext();
    } catch (e) {
      console.error('Failed to start the next consultation', e);
      await this.router.navigate(['/queue']);
    } finally {
      this.actionInFlight = false;
    }
  }

  private async advanceToNext(): Promise<void> {
    this.nextStartRequestId ||= newRequestId();
    const nextAttending = await this.resolveResponsibleDoctorId();
    if (this.currentUser?.role === 'admin' && nextAttending == null) {
      this.router.navigate(['/queue']);
      return;
    }
    try {
      const nextEncounter = await this.dataService.invoke<any>('beginNextConsultation', {
        startRequestId: this.nextStartRequestId,
        ...(nextAttending ? { doctorId: nextAttending.doctorId, attributionReason: nextAttending.attributionReason } : {})
      });
      this.nextStartRequestId = null;
      if (nextEncounter) {
        this.ngZone.run(() => {
          this.patientId = nextEncounter.patient_id;
          this.encounterId = nextEncounter.id;
          this.editingVisitId = null;
          this.dropPendingMedicines();
          this.visitForm.reset({ amount_paid: 0, prescription: [] });
          this.currentPrescription = [];
          this.savedDraft = null;
          this.isConsulting = true;
          this.router.navigate(['/visit', nextEncounter.patient_id], {
            state: { isConsulting: true, encounterId: nextEncounter.id }
          });
        });
      } else {
        this.isConsulting = false;
        // Null means no actionable row: distinguish a truly empty queue from
        // entries blocked behind active (e.g. postponed) consultations.
        const remaining = await this.dataService.invoke<any[]>('getQueue').catch(() => []);
        const waitingCount = (remaining || []).filter((q: any) => q.status === 'waiting').length;
        if (waitingCount > 0) {
          this.toastService?.info(`${waitingCount} patient(s) still in queue, but each has an active consultation pending. Resume them from the queue.`, 'Queue blocked');
        } else if ((remaining || []).length > 0) {
          this.toastService?.info('Consultations are still in progress elsewhere. The queue has nothing waiting to auto-start.', 'Nothing to start');
        } else {
          this.toastService?.success('All consultations are complete.', 'Queue is empty');
        }
        this.router.navigate(['/queue']);
      }
    } catch (e) {
      console.error('Failed to start the next consultation', e);
      await this.dialogService?.open({
        title: 'Handoff failed',
        message: 'The current consultation is finished, but the next patient could not be opened. Retry to resume safely.',
        type: 'error'
      });
    }
  }

  async completeConsult(manageActionLock = true): Promise<boolean> {
    if (this.visitForm.invalid) {
      this.visitForm.markAllAsTouched();
      this.toastService?.warning('Add a diagnosis before finishing the consultation.', 'Incomplete chart');
      return false;
    }

    if (!this.encounterId || (manageActionLock && this.actionInFlight)) return false;
    // Checked without awaiting when the lines are fine, so a second click
    // still meets the action lock taken in executeCompleteConsult.
    if (this.prescriptionIssues()) {
      await this.prescriptionReady();
      return false;
    }

    return this.verifyAllergySafety(() => this.executeCompleteConsult(manageActionLock));
  }

  private async executeCompleteConsult(manageActionLock: boolean): Promise<boolean> {
    try {
      if (manageActionLock) this.actionInFlight = true;
      await this.dataService.invoke('completeConsultation', {
        encounterId: this.encounterId,
        visit: this.currentVisitData()
      });
      this.markClean();
      if (manageActionLock) this.isConsulting = false;
      return true;
    } catch (e) {
      console.error('Failed to end consult', e);
      await this.dialogService?.open({
        title: 'Finish failed',
        message: `${this.errorMessage(e, 'The consultation could not be finished.')} Your encounter remains open.`,
        type: 'error'
      });
      return false;
    } finally {
      if (manageActionLock) this.actionInFlight = false;
    }
  }

  copyLastVisit() {
    if (this.history.length > 0) this.copyVisit(this.history[0]);
  }

  /** Diagnosis and medicines only: notes are never copied. */
  copyVisit(visit: Visit) {
    if (!this.canEditChart) return;
    this.conditionPresetGeneration += 1;
    this.visitForm.patchValue({
      diagnosis: visit.diagnosis,
      diagnosis_type: visit.diagnosis_type
    });
    this.offerMedicines(visit.prescription || []);
  }

  medicineNames(lines: any[]): string {
    return lines.map((line) => line.medicine || line.dosage).join(', ');
  }

  /** Fills an empty prescription directly; with typed lines, asks first. */
  private offerMedicines(source: any[]): void {
    // Copies: typing on these rows must not change the history or the presets.
    const incoming = source.filter((line) => !isBlankRxLine(line)).map((line) => ({ ...line }));
    if (incoming.length === 0) return;
    const typed = (this.currentPrescription || []).filter((line) => !isBlankRxLine(line));
    if (typed.length === 0) {
      this.setMedicines(incoming);
    } else if (rxLinesKey(typed) !== rxLinesKey(incoming)) {
      this.rxChoice = { typed, incoming };
    }
  }

  decideRx(choice: 'keep' | 'add' | 'replace'): void {
    const pending = this.rxChoice;
    this.rxChoice = null;
    if (!pending || choice === 'keep' || !this.canEditChart) return;
    this.setMedicines(choice === 'add' ? [...pending.typed, ...pending.incoming] : pending.incoming);
  }

  private setMedicines(lines: any[]): void {
    this.currentPrescription = lines;
    this.visitForm.patchValue({ prescription: lines });
    this.invalidateStaleOverride(lines);
  }

  /** A preset still loading, or a question still open, belongs to the chart being left. */
  private dropPendingMedicines(): void {
    this.conditionPresetGeneration += 1;
    this.rxChoice = null;
  }

  /** A stored override reason covers exactly the stored lines, not later edits. */
  private rememberStoredOverride(reason: unknown, lines: unknown): void {
    this.overriddenPrescriptionJson = reason ? JSON.stringify(lines || []) : null;
  }

  async postponeConsult() {
    if (!this.encounterId || this.actionInFlight) return;
    try {
      this.actionInFlight = true;
      await this.dataService.invoke('postponeConsultation', {
        encounterId: this.encounterId,
        visit: this.visitForm.valid ? this.currentVisitData() : undefined
      });
      this.markClean();
      this.router.navigate(['/queue']);
    } catch (e) {
      console.error(e);
      await this.dialogService?.open({
        title: 'Postpone failed',
        message: this.errorMessage(e, 'The consultation could not be postponed.'),
        type: 'error'
      });
    } finally {
      this.actionInFlight = false;
    }
  }

  private currentVisitData() {
    return { ...this.visitForm.value };
  }

  private applyViewIntent(source: Record<string, any> | null | undefined) {
    const isViewMode = source?.['mode'] === 'view';
    const visitId = source?.['visitId'];
    this.viewMode = isViewMode;
    this.viewVisitId = isViewMode && visitId != null && visitId !== ''
      ? Number(visitId)
      : null;
    if (!isViewMode) this.viewedVisit = null;
  }

  private async loadFinishedVisitView() {
    const [visits, patient, vitals, safetyContext] = await Promise.all([
      this.dataService.invoke<any[]>('getVisits', this.patientId),
      this.dataService.invoke<any>('getPatientById', this.patientId),
      this.dataService.invoke<any>('getVitals', this.patientId),
      this.dataService.invoke<any>('getPatientSafetyContext', this.patientId).catch(() => null)
    ]);
    const finished = (visits || []).filter((visit: any) => visit.status !== 'in-progress');
    const target = this.viewVisitId != null
      ? finished.find((visit: any) => Number(visit.id) === Number(this.viewVisitId))
      : undefined;

    this.ngZone.run(() => {
      this.patient = patient;
      this.history = finished;
      this.latestVitals = vitals;
      this.patientVitals = vitals;
      this.visitVitals = null;
      this.patientSafetyContext = safetyContext;
      this.activeEncounterReadOnly = false;
      this.encounterId = null;
      this.isConsulting = false;
      this.editingVisitId = null;
      this.viewedVisit = target || null;
      if (target) {
        this.patchVisitSnapshot(target);
      } else if (this.viewVisitId != null) {
        this.consultationLoadError = 'Could not load this visit.';
      }
      this.setChartWritable(false);
    });
    void this.loadInvoices();
  }

  private async generateVisitPdf(visit: any, options: { provisional?: boolean; unsaved?: boolean } = {}) {
    const settings = await this.dataService.invoke<any>('getPublicSettings');
    const currentUser = this.authService.getUser();
    const doctor = {
      name: currentUser?.name || settings?.doctor_name || 'Doctor',
      specialty: currentUser?.specialty || 'General',
      license_number: currentUser?.license_number || settings?.license_key || ''
    };
    await this.pdfService.generatePrescription(
      { ...visit, date: visit.date || new Date() },
      this.patient,
      doctor,
      options
    );
  }

  private patchVisitSnapshot(visit: any) {
    this.dropPendingMedicines();
    this.rememberStoredOverride(visit.allergy_override_reason, visit.prescription);
    this.viewedVisit = visit;
    this.showVitalsOf(visit);
    this.visitForm.patchValue({
      symptoms: visit.symptoms || '',
      examination_notes: visit.examination_notes || '',
      diagnosis: visit.diagnosis || '',
      diagnosis_type: visit.diagnosis_type || '',
      prescription: visit.prescription || [],
      amount_paid: visit.amount_paid || 0,
      allergy_override_reason: visit.allergy_override_reason || '',
      follow_up_date: visit.follow_up_date || '',
      investigations: visit.investigations || []
    });
    this.currentPrescription = visit.prescription || [];
    this.markClean();
    this.visitOrders = [];
    if (visit?.id) void this.loadVisitOrders(visit.id);
    void this.loadSourceBooking(visit?.id);
  }

  private patchEncounter(encounter: any) {
    this.dropPendingMedicines();
    this.rememberStoredOverride(encounter.allergy_override_reason, encounter.prescription);
    this.visitForm.patchValue({
      symptoms: encounter.symptoms || '',
      examination_notes: encounter.examination_notes || '',
      diagnosis: encounter.diagnosis || '',
      diagnosis_type: encounter.diagnosis_type || '',
      prescription: encounter.prescription || [],
      amount_paid: encounter.amount_paid || 0,
      allergy_override_reason: encounter.allergy_override_reason || '',
      follow_up_date: encounter.follow_up_date || '',
      investigations: encounter.investigations || []
    });
    this.currentPrescription = encounter.prescription || [];
    void this.loadSourceBooking(encounter?.id);
  }

  /** Source booking for the encounter link (hidden when not permitted). */
  sourceBooking: any = null;

  private async loadSourceBooking(visitId: unknown): Promise<void> {
    const id = Number(visitId);
    if (!id) {
      this.sourceBooking = null;
      return;
    }
    try {
      this.sourceBooking = await this.dataService.invoke<any>('getAppointmentByVisit', id) || null;
    } catch {
      this.sourceBooking = null;
    }
  }

  private isAuthorizationError(error: unknown): boolean {
    const message = String((error as Error)?.message ?? error ?? '');
    return /responsible practitioner|forbidden|unauthorized/i.test(message);
  }

  openVitalsModal(): void {
    if (!this.canEditChart) return;
    this.showVitalsModal = true;
  }

  closeVitalsModal(): void {
    this.showVitalsModal = false;
  }

  onVitalsSaved(vitals: any): void {
    this.patientVitals = vitals;
    this.visitVitals = vitals;
    if (this.editingVisitId != null) {
      this.history = this.history.map((visit) => visit.id === this.editingVisitId ? { ...visit, vitals } : visit);
    } else {
      this.latestVitals = vitals;
    }
    this.closeVitalsModal();
  }

  hasBp(v: any): boolean {
    return Boolean(v && this.isVitalPresent(v.systolic_bp) && this.isVitalPresent(v.diastolic_bp));
  }

  isVitalPresent(val: unknown): boolean {
    return val !== null && val !== undefined && val !== '' && !Number.isNaN(val);
  }

  hasVitalsToDisplay(v: any): boolean {
    if (!v) return false;
    return this.hasBp(v) ||
      this.isVitalPresent(v.pulse) ||
      this.isVitalPresent(v.temperature) ||
      this.isVitalPresent(v.spo2) ||
      this.isVitalPresent(v.weight) ||
      this.isVitalPresent(v.height);
  }

  formatVitalsObjective(v: any): string {
    if (!v) return '';
    const parts: string[] = [];
    if (this.hasBp(v)) parts.push(`BP: ${v.systolic_bp}/${v.diastolic_bp} mmHg`);
    if (this.isVitalPresent(v.pulse)) parts.push(`Pulse: ${v.pulse} bpm`);
    if (this.isVitalPresent(v.temperature)) parts.push(`Temp: ${v.temperature} ${v.units?.temperature || '°F'}`);
    if (this.isVitalPresent(v.spo2)) parts.push(`SpO2: ${v.spo2}%`);
    if (this.isVitalPresent(v.respiratory_rate)) parts.push(`RR: ${v.respiratory_rate} bpm`);
    if (this.isVitalPresent(v.weight)) parts.push(`Weight: ${v.weight} ${v.units?.weight || 'kg'}`);
    if (this.isVitalPresent(v.height)) parts.push(`Height: ${v.height} cm`);
    if (this.isVitalPresent(v.bmi)) parts.push(`BMI: ${v.bmi}`);
    return parts.join('\n');
  }

  goBack() {
    this.router.navigate(['/queue']);
  }
}
