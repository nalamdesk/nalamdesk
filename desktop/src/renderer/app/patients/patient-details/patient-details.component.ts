import { Component, NgZone, OnInit, OnDestroy, Optional, inject } from '@angular/core';
import { CommonModule, DatePipe } from '@angular/common';
import { FormsModule, ReactiveFormsModule, FormBuilder, FormGroup, Validators } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { PracticeProfileService } from '../../services/practice-profile.service';

import { DataService } from '../../services/api.service';
import { AuthService } from '../../services/auth.service';
import { DialogService } from '../../shared/services/dialog.service';
import { DoctorPickService, SOLE_PRACTITIONER_REASON } from '../../shared/services/doctor-pick.service';
import { DatePickerComponent } from '../../shared/components/date-picker/date-picker.component';
import { SharedTableComponent } from '../../shared/components/table/table.component';
import { AbhaModalComponent } from '../abha-modal.component';
import { AbhaDraftService } from '../abha-draft.service';
import { abdmAvailable } from '../../services/abdm-availability';
import { buildOpConsultRecord } from '../../../../shared/fhir/serializer';
import { deriveAge } from '../../../../shared/patient-age';
import { ColDef } from 'ag-grid-community';
import { newRequestId } from '../../services/request-id';
import { ReasonDialogComponent } from '../../shared/components/reason-dialog/reason-dialog.component';
import { IDENTIFIER_SYSTEMS, validateIdentifier } from '../../../../shared/patient-identifiers';
import { localDateISO } from '../../../../shared/local-date';
import { LabResultsPanelComponent } from '../lab-results/lab-results-panel.component';
import { TranslatePipe } from '../../i18n/t.pipe';
import { DialogDirective } from '../../shared/directives/dialog.directive';
import { isSealedRecords } from '../../services/sealed-mode';
import { PatientChartPhoneComponent } from './patient-chart-phone.component';
import { isPhone } from '../../shared/phone';
import { documentName, fileDate, finishPrint, preparePrint } from '../../shared/print/print';
import { LoadingRowsComponent, LoadingValueComponent } from '../../shared/components/loading/loading.component';

/** How long, and how often, the outside records are looked at again after asking for them. */
const ARRIVALS_MS = 5 * 60 * 1000;
const ARRIVALS_EVERY_MS = 10_000;

@Component({
    selector: 'app-patient-details',
    standalone: true,
    imports: [PatientChartPhoneComponent, TranslatePipe, CommonModule, FormsModule, ReactiveFormsModule, DatePickerComponent, SharedTableComponent, AbhaModalComponent, ReasonDialogComponent, LabResultsPanelComponent, DialogDirective, LoadingRowsComponent, LoadingValueComponent],
    styles: [`
        @media print {
            .chart-page { height: auto !important; overflow: visible !important; }

            /* Hide everything by default */
            div.chart-page > div:first-child, /* Header */
            div.chart-page > div:nth-child(2) { /* Main Content */
                display: none !important;
            }

            /* Show ONLY the receipt modal content */
            .print-scope-receipt {
                position: static !important;
                background: white !important;
                display: block !important;
            }
            .print-scope-receipt > div {
                box-shadow: none !important;
                max-width: 100% !important;
                max-height: none !important;
                border-radius: 0 !important;
            }

            /* Hide modal close button & actions */
            .print-scope-receipt button,
            .print-scope-receipt .border-t {
                display: none !important;
            }

            /* Ensure body is visible and formatted */
            .p-8 { padding: 0 !important; }
            .overflow-y-auto { overflow: visible !important; }
            
            /* Typography for Print */
            body { font-family: serif; font-size: 12pt; color: black; }
            h1 { font-size: 18pt; margin-bottom: 0.5rem; }
            p { margin-bottom: 0.25rem; }
            table { width: 100%; border-collapse: collapse; margin-top: 1rem; }
            th, td { border-bottom: 1px solid #ddd; padding: 4px; text-align: left; }
            th { font-weight: bold; }
        }
    `],
    template: `
    <div class="chart-page h-full overflow-y-auto bg-gray-50 flex flex-col">
      <app-patient-chart-phone *ngIf="phone()" [chart]="this">
        <ng-container *ngTemplateOutlet="identifiersCard"></ng-container>
      </app-patient-chart-phone>

      <!-- Header / Breadcrumbs -->
      <div *ngIf="!phone()" class="bg-white border-b px-4 md:px-6 py-3 flex flex-wrap justify-between items-center gap-2 sticky top-0 z-10">
        <div class="flex w-full md:w-auto min-w-0 items-center gap-2 text-sm text-gray-500">
          <button type="button" class="shrink-0 hover:text-blue-600" (click)="goBack()">{{ 'Patients' | t }}</button>
          <span>/</span>
          <span class="min-w-0 truncate font-medium text-gray-800">{{ patient?.name || 'Loading...' }}</span>
        </div>
        <div class="flex w-full md:w-auto flex-wrap gap-2 md:gap-3">
             <button *ngIf="patient?.active === 0" (click)="unarchivePatient()" class="text-emerald-700 hover:bg-emerald-50 px-3 py-1 rounded text-sm font-medium transition border border-emerald-200">{{ 'Restore chart' | t }}</button>
             <button *ngIf="patient?.active !== 0 && (currentUser?.role === 'admin' || currentUser?.role === 'doctor' || currentUser?.role === 'receptionist')" (click)="askArchivePatient()" class="text-amber-700 hover:bg-amber-50 px-3 py-1 rounded text-sm font-medium transition border border-transparent hover:border-amber-100">{{ 'Archive chart' | t }}</button>
             <button *ngIf="currentUser?.role === 'admin' || currentUser?.role === 'doctor'" (click)="openMergeModal()" class="text-blue-600 hover:bg-blue-50 px-3 py-1 rounded text-sm font-medium transition border border-blue-200">{{ 'Merge' | t }}</button>
             <button *ngIf="currentUser?.role === 'admin' || currentUser?.role === 'doctor'" (click)="startConsult()" [disabled]="startingConsult" class="order-first w-full justify-center md:order-none md:w-auto bg-blue-600 text-white px-6 py-2 rounded hover:bg-blue-700 font-bold shadow-sm flex items-center gap-2 transition disabled:opacity-50">
                {{ 'Start Consultation' | t }}
             </button>
        </div>
      </div>

      <div class="w-full" [ngClass]="phone() ? '' : 'flex-1 p-4 md:p-6 grid grid-cols-12 gap-4 md:gap-6'">
        
        <!-- LEFT COL: Profile & Vitals -->
        <div class="col-span-12 md:col-span-4 space-y-4" *ngIf="!phone()">
            <!-- Profile Card -->
            <div class="bg-white rounded-lg shadow-sm border border-gray-200 p-6 relative overflow-hidden">
                <div class="absolute top-0 left-0 w-full h-1 bg-blue-600"></div>
                <div class="flex justify-between items-start mb-4">
                    <div class="w-16 h-16 rounded-full bg-blue-100 text-blue-600 flex items-center justify-center text-2xl font-bold">
                        {{ patient?.name?.charAt(0) || '?' }}
                    </div>
                    <button class="text-gray-500 hover:text-blue-600 font-bold text-sm" (click)="openEditModal()">EDIT</button>
                </div>
                <h1 class="text-2xl font-bold text-gray-800 mb-1 break-words">{{ patient?.name }}</h1>
                <p class="text-sm text-gray-500 font-medium mb-1">{{ displayAge }} Years / {{ patient?.gender }}</p>
                <p *ngIf="patient?.mrn" class="text-xs text-gray-500 font-mono mb-4">MRN {{ patient?.mrn }}</p>
                <!-- Absorbed chart banner: read-only pointer to the survivor -->
                <div *ngIf="patient?.merged_into" class="mb-4 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm">
                    <div class="font-bold text-amber-800 text-xs uppercase tracking-wider mb-1">Merged chart</div>
                    <p class="text-gray-600 text-xs mb-2">This record was merged into chart #{{ patient?.merged_into }}. Its history moved with it.</p>
                    <div class="flex gap-2">
                        <button (click)="goToPatient(patient.merged_into)" class="text-xs text-blue-600 border border-blue-200 hover:bg-blue-50 px-2.5 py-1 rounded">Open surviving chart</button>
                        <button *ngIf="currentUser?.role === 'admin' || currentUser?.role === 'doctor'" (click)="unmergeChart()" class="text-xs text-gray-600 border border-gray-300 hover:bg-gray-100 px-2.5 py-1 rounded">Unmerge</button>
                    </div>
                </div>
                <div *ngIf="patient?.active === 0" class="mb-4 rounded-lg border border-gray-300 bg-gray-100 p-3 text-sm">
                    <div class="font-bold text-gray-700 text-xs uppercase tracking-wider mb-1">Archived chart</div>
                    <p class="text-gray-600 text-xs mb-1">Hidden from lists and counts. Direct link still opens.</p>
                    <p *ngIf="patient?.archive_reason" class="text-gray-600 text-xs">Reason: {{ patient.archive_reason }}</p>
                </div>
                
                <div class="space-y-3 pt-4 border-t border-gray-100">
                    <div class="flex items-center gap-3 text-sm text-gray-600">
                        {{ patient?.mobile }}
                    </div>
                    <div class="flex items-center justify-between gap-3 text-sm" *ngIf="currentUser?.role !== 'nurse'">
                        <span class="text-gray-600 truncate">
                          <span class="text-xs text-gray-500 mr-1">{{ profileService?.mode() === 'international' ? 'MRN' : 'Health ID' }}</span>
                          {{ profileService?.mode() === 'international' ? (patient?.mrn || '—') : (patient?.abha_address || 'No health ID linked') }}
                        </span>
                        <button *ngIf="hasAbdm && profileService?.mode() !== 'international'" class="text-blue-600 hover:underline font-medium text-xs shrink-0" (click)="showAbhaModal = true">
                            {{ abhaUnfinished ? 'Finish setup' : patient?.abha_address ? 'Manage' : 'Link Health ID' }}
                        </button>
                    </div>
                    <div class="flex items-center gap-3 text-sm text-gray-600">
                        {{ patient?.address || 'No address' }}
                    </div>
                    <div class="flex items-center gap-3 text-sm text-gray-600">
                        {{ patient?.blood_group || '-' }}
                    </div>
                </div>
            </div>

            <ng-container *ngTemplateOutlet="identifiersCard"></ng-container>

            <!-- Vitals Snapshot -->
            <div class="bg-white rounded-lg shadow-sm border border-gray-200 p-6">
                <h3 class="font-bold text-gray-800 mb-4">Last Vitals
                    <span *ngIf="vitals?.effective_time" class="ml-2 text-xs font-normal text-gray-500" data-testid="last-vitals-date">{{ vitals.effective_time | date:'d MMM y' }}</span>
                </h3>
                <div *ngIf="hasVitalsToDisplay(vitals); else noVitals" class="grid grid-cols-2 gap-4">
                    <div class="p-3 bg-gray-50 rounded border border-gray-100">
                        <div class="text-xs text-gray-500 uppercase font-bold">BP</div>
                        <div class="text-lg font-mono font-bold text-gray-800">
                            {{ hasBp(vitals) ? (vitals.systolic_bp + '/' + vitals.diastolic_bp) : '--' }}
                        </div>
                    </div>
                     <div class="p-3 bg-gray-50 rounded border border-gray-100">
                        <div class="text-xs text-gray-500 uppercase font-bold">Pulse</div>
                        <div class="text-lg font-mono font-bold text-gray-800">
                            {{ isVitalPresent(vitals.pulse) ? vitals.pulse : '--' }}
                            <span *ngIf="isVitalPresent(vitals.pulse)" class="text-xs font-normal">bpm</span>
                        </div>
                    </div>
                     <div class="p-3 bg-gray-50 rounded border border-gray-100">
                        <div class="text-xs text-gray-500 uppercase font-bold">Temp</div>
                        <div class="text-lg font-mono font-bold text-gray-800">
                            {{ isVitalPresent(vitals.temperature) ? vitals.temperature : '--' }}
                            <span *ngIf="isVitalPresent(vitals.temperature)" class="text-xs font-normal">{{ vitals.units?.temperature || '°F' }}</span>
                        </div>
                    </div>
                     <div class="p-3 bg-gray-50 rounded border border-gray-100">
                        <div class="text-xs text-gray-500 uppercase font-bold">Weight</div>
                        <div class="text-lg font-mono font-bold text-gray-800">
                            {{ isVitalPresent(vitals.weight) ? vitals.weight : '--' }}
                            <span *ngIf="isVitalPresent(vitals.weight)" class="text-xs font-normal">{{ vitals.units?.weight || 'kg' }}</span>
                        </div>
                    </div>
                </div>
                <ng-template #noVitals>
                    <div *ngIf="loaded" class="text-sm text-gray-500 italic text-center py-4">No vitals recorded.</div>
                    <app-loading-rows *ngIf="!loaded" [rows]="2"></app-loading-rows>
                </ng-template>
            </div>
            <!-- Clinical Safety Summary Card -->
            <div class="bg-white rounded-lg shadow-sm border border-gray-200 p-6">
                <div class="flex items-center justify-between mb-3">
                    <h3 class="font-bold text-gray-800 flex items-center gap-2">
                        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor" class="w-4 h-4"><path stroke-linecap="round" stroke-linejoin="round" d="M9 12.75 11.25 15 15 9.75m-3-7.036A11.959 11.959 0 0 1 3.598 6 11.99 11.99 0 0 0 3 9.749c0 5.592 3.824 10.29 9 11.623 5.176-1.332 9-6.03 9-11.622 0-1.31-.21-2.571-.598-3.751h-.152c-3.196 0-6.1-1.248-8.25-3.285Z" /></svg> Clinical Safety
                    </h3>
                    <span *ngIf="safetyContext && !safetyContext.has_active_allergies" class="text-xs text-gray-600" data-testid="allergy-none">
                        {{ 'No allergies recorded' | t }}
                    </span>
                </div>

                <div class="divide-y divide-gray-200 text-sm">
                    <button type="button"
                            class="w-full flex items-start justify-between gap-3 py-2 text-left hover:bg-gray-50"
                            (click)="activeTab = 'allergies'">
                        <span class="min-w-0">
                            <ng-container *ngIf="safetyContext?.has_active_allergies">
                                <span class="inline-flex items-center gap-1 text-red-700 font-semibold">
                                    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor" class="w-4 h-4 flex-none" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126ZM12 15.75h.007v.008H12v-.008Z" /></svg>
                                    Allergies
                                </span>
                                <span class="mt-1 flex flex-wrap gap-x-3 gap-y-1">
                                    <span *ngFor="let a of sortedAllergies" class="inline-flex flex-wrap items-baseline gap-x-1">
                                        <span class="font-semibold text-gray-900">{{ a.substance }}</span>
                                        <span *ngIf="isHighRiskAllergy(a)" class="text-red-700 font-semibold">High risk</span>
                                    </span>
                                </span>
                            </ng-container>
                            <span *ngIf="!safetyContext?.has_active_allergies" class="font-semibold text-gray-900">Allergies</span>
                        </span>
                        <span *ngIf="!safetyContext?.has_active_allergies" class="flex-none text-gray-600"><ng-container *ngIf="loaded">{{ safetyContext ? '0 Active' : 'Unavailable' }}</ng-container><app-loading-value *ngIf="!loaded"></app-loading-value></span>
                    </button>
                    <button type="button"
                            class="w-full flex items-start justify-between gap-3 py-2 text-left hover:bg-gray-50"
                            (click)="activeTab = 'conditions'">
                        <span class="font-medium text-gray-900">Active Problems</span>
                        <span class="flex-none font-semibold text-gray-900"><ng-container *ngIf="loaded">{{ safetyContext ? (safetyContext.active_conditions?.length || 0) : 'Unavailable' }}</ng-container><app-loading-value *ngIf="!loaded"></app-loading-value></span>
                    </button>
                    <button type="button"
                            class="w-full flex items-start justify-between gap-3 py-2 text-left hover:bg-gray-50"
                            (click)="activeTab = 'medications'">
                        <span class="font-medium text-gray-900">Active Medications</span>
                        <span class="flex-none font-semibold text-gray-900"><ng-container *ngIf="loaded">{{ safetyContext ? (safetyContext.active_medications?.length || 0) : 'Unavailable' }}</ng-container><app-loading-value *ngIf="!loaded"></app-loading-value></span>
                    </button>
                </div>
            </div>
        </div>

        <!-- RIGHT COL: Tabbed Clinical Chart -->
        <!-- A phone uses this column for lab results and outside records only. -->
        <div class="col-span-12 md:col-span-8 min-w-0" [ngClass]="phone() ? 'px-4 pt-3 pb-6' : ''"
             *ngIf="!phone() || activeTab === 'labs' || activeTab === 'external'">
<div class="bg-white rounded-lg shadow-sm border border-gray-200 flex flex-col" [ngClass]="phone() ? '' : 'h-[calc(100vh-15rem)] min-h-[360px]'">
                <div *ngIf="!phone()" class="px-6 py-3 border-b flex flex-wrap justify-between items-center bg-gray-50/50 rounded-t-lg gap-2">
                    <!-- Tabs -->
                    <div class="flex max-w-full items-center gap-2 overflow-x-auto">
                        <button type="button" (click)="activeTab = 'visits'"
                                [class.bg-white]="activeTab === 'visits'"
                                [class.shadow-sm]="activeTab === 'visits'"
                                [class.text-blue-600]="activeTab === 'visits'"
                                [class.font-bold]="activeTab === 'visits'"
                                [class.text-gray-600]="activeTab !== 'visits'"
                                class="px-3 py-1.5 rounded-lg text-sm transition">
                            Visits<span *ngIf="loaded"> ({{ visits.length }})</span>
                        </button>
                        <button type="button" (click)="activeTab = 'allergies'"
                                [class.bg-white]="activeTab === 'allergies'"
                                [class.shadow-sm]="activeTab === 'allergies'"
                                [class.text-red-600]="activeTab === 'allergies'"
                                [class.font-bold]="activeTab === 'allergies'"
                                [class.text-gray-600]="activeTab !== 'allergies'"
                                class="px-3 py-1.5 rounded-lg text-sm transition flex items-center gap-1.5">
                            <span>Allergies</span>
                            <span *ngIf="safetyContext?.active_allergies?.length" class="text-[10px] max-md:text-xs bg-red-100 text-red-700 font-bold px-1.5 py-0.5 rounded-full">
                                {{ safetyContext.active_allergies.length }}
                            </span>
                            <span *ngIf="loaded && safetyContext && !safetyContext.active_allergies?.length" class="text-[10px] max-md:text-xs text-gray-500">
                                ({{ allergies.length }})
                            </span>
                        </button>
                        <button type="button" (click)="activeTab = 'conditions'"
                                [class.bg-white]="activeTab === 'conditions'"
                                [class.shadow-sm]="activeTab === 'conditions'"
                                [class.text-amber-700]="activeTab === 'conditions'"
                                [class.font-bold]="activeTab === 'conditions'"
                                [class.text-gray-600]="activeTab !== 'conditions'"
                                class="px-3 py-1.5 rounded-lg text-sm transition">
                            Problems<span *ngIf="loaded"> ({{ conditions.length }})</span>
                        </button>
                        <button type="button" (click)="activeTab = 'medications'"                                [class.bg-white]="activeTab === 'medications'"
                                [class.shadow-sm]="activeTab === 'medications'"
                                [class.text-green-700]="activeTab === 'medications'"
                                [class.font-bold]="activeTab === 'medications'"
                                [class.text-gray-600]="activeTab !== 'medications'"
                                class="px-3 py-1.5 rounded-lg text-sm transition">
                            Medications<span *ngIf="loaded"> ({{ medications.length }})</span>
                        </button>
                        <button type="button" (click)="activeTab = 'appointments'"                                [class.bg-white]="activeTab === 'appointments'"
                                [class.shadow-sm]="activeTab === 'appointments'"
                                [class.text-blue-600]="activeTab === 'appointments'"
                                [class.font-bold]="activeTab === 'appointments'"
                                [class.text-gray-600]="activeTab !== 'appointments'"
                                class="px-3 py-1.5 rounded-lg text-sm transition">
                            Appointments<span *ngIf="loaded"> ({{ appointments.length }})</span>
                        </button>
                        <button type="button" (click)="activeTab = 'labs'"
                                [class.bg-white]="activeTab === 'labs'"
                                [class.shadow-sm]="activeTab === 'labs'"
                                [class.text-blue-600]="activeTab === 'labs'"
                                [class.font-bold]="activeTab === 'labs'"
                                [class.text-gray-600]="activeTab !== 'labs'"
                                class="px-3 py-1.5 rounded-lg text-sm transition">
                            Lab results
                        </button>
                        <button type="button" *ngIf="hasAbdm" (click)="openExternalTab()"
                                [class.bg-white]="activeTab === 'external'"
                                [class.shadow-sm]="activeTab === 'external'"
                                [class.text-blue-600]="activeTab === 'external'"
                                [class.font-bold]="activeTab === 'external'"
                                [class.text-gray-600]="activeTab !== 'external'"
                                class="px-3 py-1.5 rounded-lg text-sm transition flex items-center gap-1.5">
                            <span>External</span>
                            <span *ngIf="externalRecords.length" class="text-[10px] max-md:text-xs bg-blue-100 text-blue-700 font-bold px-1.5 py-0.5 rounded-full">
                                {{ externalRecords.length }}
                            </span>
                        </button>
                    </div>

                    <!-- Right Actions depending on tab -->
                    <div class="flex items-center gap-2">
                        <button (click)="refreshTab()" class="text-xs text-blue-600 hover:underline">Refresh</button>
                    </div>
                </div>

                <!-- TAB: VISITS (standard AG Grid) -->
                <div *ngIf="activeTab === 'visits'" class="flex-1 min-h-0 overflow-hidden">
                    <app-shared-table [rowData]="visits" [columnDefs]="visitColumnDefs" [pagination]="true" [pageSize]="10">
                        <div toolbar-left class="flex items-center gap-2">
                            <span class="text-xs text-gray-500">{{ visits.length }} recorded</span>
                        </div>
                    </app-shared-table>
                </div>

                <!-- TAB: ALLERGIES (standard AG Grid) -->
                <div *ngIf="activeTab === 'allergies'" class="flex-1 min-h-0 overflow-hidden">
                    <app-shared-table [rowData]="allergies" [columnDefs]="allergyColumnDefs" [pagination]="true" [pageSize]="10">
                        <div toolbar-left class="flex items-center gap-2">
                            <span class="text-xs text-gray-500">{{ allergies.length }} recorded</span>
                            <button *ngIf="canMutateSafety" (click)="openAddAllergyModal()" class="text-xs bg-red-50 text-red-700 border border-red-200 hover:bg-red-100 font-bold px-2.5 py-1.5 rounded flex items-center gap-1 transition">
                                <span>+</span> Add Allergy
                            </button>
                        </div>
                    </app-shared-table>
                </div>

                <!-- TAB: CONDITIONS / PROBLEMS (standard AG Grid) -->
                <div *ngIf="activeTab === 'conditions'" class="flex-1 min-h-0 overflow-hidden">
                    <app-shared-table [rowData]="conditions" [columnDefs]="conditionColumnDefs" [pagination]="true" [pageSize]="10">
                        <div toolbar-left class="flex items-center gap-2">
                            <span class="text-xs text-gray-500">{{ conditions.length }} recorded</span>
                            <button *ngIf="canMutateSafety" (click)="openAddConditionModal()" class="text-xs bg-amber-50 text-amber-800 border border-amber-200 hover:bg-amber-100 font-bold px-2.5 py-1.5 rounded flex items-center gap-1 transition">
                                <span>+</span> Add Problem
                            </button>
                        </div>
                    </app-shared-table>
                </div>

                <!-- TAB: MEDICATIONS (standard AG Grid) -->
                <div *ngIf="activeTab === 'medications'" class="flex-1 min-h-0 overflow-hidden">
                    <app-shared-table [rowData]="medications" [columnDefs]="medicationColumnDefs" [pagination]="true" [pageSize]="10">
                        <div toolbar-left class="flex items-center gap-2">
                            <span class="text-xs text-gray-500">{{ medications.length }} recorded</span>
                            <button *ngIf="canMutateSafety" (click)="openAddMedicationModal()" class="text-xs bg-green-50 text-green-800 border border-green-200 hover:bg-green-100 font-bold px-2.5 py-1.5 rounded flex items-center gap-1 transition">
                                <span>+</span> Add Medication
                            </button>
                        </div>
                    </app-shared-table>
                </div>

                <!-- TAB: APPOINTMENTS (upcoming + history, issue #19) -->
                <div *ngIf="activeTab === 'appointments'" class="flex-1 min-h-0 overflow-y-auto p-4 md:p-6 space-y-4">
                    <div>
                        <h4 class="text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">Upcoming<span *ngIf="loaded"> ({{ upcomingAppointments.length }})</span></h4>
                        <div *ngIf="loaded && upcomingAppointments.length === 0" class="text-xs text-gray-500">No upcoming bookings</div>
                        <app-loading-rows *ngIf="!loaded && upcomingAppointments.length === 0" [rows]="2"></app-loading-rows>
                        <div *ngFor="let a of upcomingAppointments" class="bg-white rounded-lg border border-gray-200 p-3 mb-2 shadow-sm">
                            <div class="flex items-center justify-between gap-2">
                                <span class="text-sm font-bold text-gray-800">{{ a.date }} · {{ a.time || '--:--' }}</span>
                                <span class="text-[10px] max-md:text-xs font-bold uppercase tracking-wider px-2 py-0.5 rounded-full bg-blue-100 text-blue-700">{{ a.status }}</span>
                            </div>
                            <div *ngIf="a.reason" class="text-xs text-gray-500 mt-1 truncate">{{ a.reason }}</div>
                        </div>
                    </div>
                    <div>
                        <h4 class="text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">History<span *ngIf="loaded"> ({{ pastAppointments.length }})</span></h4>
                        <div *ngIf="loaded && pastAppointments.length === 0" class="text-xs text-gray-500">No past bookings</div>
                        <app-loading-rows *ngIf="!loaded && pastAppointments.length === 0" [rows]="2"></app-loading-rows>
                        <div *ngFor="let a of pastAppointments" class="bg-gray-50 rounded-lg border border-gray-200 p-3 mb-2">
                            <div class="flex items-center justify-between gap-2">
                                <span class="text-sm font-semibold text-gray-600">{{ a.date }} · {{ a.time || '--:--' }}</span>
                                <span class="text-[10px] max-md:text-xs font-bold uppercase tracking-wider px-2 py-0.5 rounded-full bg-gray-200 text-gray-600">{{ a.status }}</span>
                            </div>
                            <div *ngIf="a.reason" class="text-xs text-gray-500 mt-1 truncate">{{ a.reason }}</div>
                        </div>
                    </div>
                </div>

                <!-- TAB: EXTERNAL RECORDS (M3 HIU) -->
                <div *ngIf="activeTab === 'labs'" class="flex-1 min-h-0 overflow-y-auto p-4 md:p-6">
                    <app-lab-results-panel [patientId]="patientId" [role]="currentUser?.role || ''"></app-lab-results-panel>
                </div>

                <div *ngIf="activeTab === 'external'" class="flex-1 min-h-0 overflow-y-auto p-4 md:p-6 space-y-4">
                    <ng-container>
                    <div class="flex items-center justify-between gap-2">
                        <span class="text-xs text-gray-500">{{ externalRecords.length }} outside record(s)</span>
                        <div class="flex items-center gap-2">
                            <button *ngIf="canMutateSafety" (click)="toggleConsentForm()" class="text-xs bg-blue-50 text-blue-700 border border-blue-200 hover:bg-blue-100 font-bold px-2.5 py-1.5 rounded transition">Request records</button>
                            <button *ngIf="canMutateSafety && externalRecords.length > 0" (click)="clearExternalCache()" class="text-xs text-gray-500 hover:text-red-600 border border-gray-200 hover:border-red-200 px-2.5 py-1.5 rounded transition">Clear cache</button>
                        </div>
                    </div>

                    <div *ngIf="showConsentForm" class="rounded-lg border border-blue-200 bg-blue-50/50 p-4 space-y-3">
                        <label *ngIf="consentDoctors.length" class="block text-xs font-semibold text-gray-700">Requesting doctor
                            <select [(ngModel)]="consentForm.doctorId" class="mt-1 w-full border p-2 rounded text-sm bg-white outline-none focus:ring-2 focus:ring-blue-500">
                                <option [ngValue]="null">Choose a doctor</option>
                                <option *ngFor="let d of consentDoctors" [ngValue]="d.id">{{ d.name || d.username }}</option>
                            </select>
                        </label>
                        <label class="block text-xs font-semibold text-gray-700">Health ID address
                            <input [(ngModel)]="consentForm.abhaAddress" placeholder="name@abdm" class="mt-1 w-full border p-2 rounded text-sm outline-none focus:ring-2 focus:ring-blue-500 font-mono">
                        </label>
                        <div>
                            <div class="text-xs font-semibold text-gray-700 mb-1.5">Record types</div>
                            <div class="flex flex-wrap gap-1.5">
                                <button *ngFor="let t of HI_TYPES" type="button" (click)="toggleHiType(t)"
                                        class="px-2.5 py-1 rounded-full border text-xs font-medium transition"
                                        [ngClass]="consentForm.hiTypes.includes(t) ? 'bg-blue-600 text-white border-blue-600' : 'bg-white text-gray-600 border-gray-300 hover:border-blue-400'">{{ t }}</button>
                            </div>
                        </div>
                        <div class="grid grid-cols-2 gap-2">
                            <label class="block text-xs font-semibold text-gray-700">From (optional)
                                <input [(ngModel)]="consentForm.dateFrom" type="date" class="mt-1 w-full border p-2 rounded text-sm outline-none">
                            </label>
                            <label class="block text-xs font-semibold text-gray-700">To (optional)
                                <input [(ngModel)]="consentForm.dateTo" type="date" class="mt-1 w-full border p-2 rounded text-sm outline-none">
                            </label>
                        </div>
                        <p *ngIf="consentError" class="text-xs text-red-600">{{ consentError }}</p>
                        <div class="flex justify-end gap-2">
                            <button (click)="showConsentForm = false" class="px-4 py-2 text-sm text-gray-600 hover:bg-gray-100 rounded border bg-white transition-colors">Cancel</button>
                            <button (click)="requestExternalConsent()" [disabled]="consentBusy" class="px-4 py-2 text-sm bg-blue-600 text-white font-medium rounded hover:bg-blue-700 disabled:opacity-50 transition-colors">
                                {{ consentBusy ? 'Requesting...' : 'Send request' }}
                            </button>
                        </div>
                        <p class="text-[11px] max-md:text-xs text-gray-500">The patient approves this in their health app. Records appear here once granted and fetched.</p>
                    </div>

                    <div *ngIf="externalConsents.length > 0" class="space-y-2">
                        <div *ngFor="let c of externalConsents" class="flex items-center justify-between gap-2 rounded-lg border border-gray-200 p-2.5 text-xs">
                            <div class="min-w-0">
                                <div class="font-mono font-semibold text-gray-800 truncate">{{ c.abha_address }}</div>
                                <div class="text-gray-500 truncate">{{ consentTypesText(c) }}{{ c.date_from ? ' • ' + c.date_from + ' → ' + (c.date_to || 'now') : '' }}</div>
                                <div *ngIf="c.status === 'failed' && c.error" class="text-red-600 truncate">{{ c.error }}</div>
                            </div>
                            <div class="flex items-center gap-2 shrink-0">
                                <span class="px-2 py-0.5 rounded uppercase text-[10px] max-md:text-xs font-bold" [ngClass]="consentChipClass(c.status)">{{ c.status }}</span>
                                <button *ngIf="c.status === 'requested'" (click)="loadExternal(true)" class="text-blue-600 border border-blue-200 hover:border-blue-400 bg-blue-50 px-2.5 py-1 rounded font-semibold">Check</button>
                                <button *ngIf="c.status === 'granted' && canMutateSafety" (click)="fetchExternal(c.id)" class="text-blue-600 border border-blue-200 hover:border-blue-400 bg-blue-50 px-2.5 py-1 rounded font-semibold">Fetch</button>
                            </div>
                        </div>
                    </div>

                    <div *ngIf="!loadingExternal && externalRecords.length === 0 && externalConsents.length === 0" class="text-center text-sm text-gray-500 py-8">
                        No outside records yet. Request them from another facility with patient consent.
                    </div>
                    <div *ngIf="loadingExternal" class="text-center text-sm text-gray-500 py-8">Loading outside records...</div>

                    <div *ngFor="let rec of externalRecords" class="rounded-lg border border-gray-200 bg-white p-4 shadow-sm">
                        <div class="flex items-start justify-between gap-2">
                            <div class="font-bold text-gray-800 text-sm">{{ rec.parsed?.title || 'Outside record' }}</div>
                            <div class="text-[11px] max-md:text-xs text-gray-500 font-mono shrink-0">{{ rec.fetchedAt ? (rec.fetchedAt | date:'shortDate') : '' }}</div>
                        </div>
                        <p *ngIf="rec.error" class="text-xs text-amber-700 mt-1">This record could not be read: {{ rec.error }}</p>
                        <div *ngIf="rec.parsed?.diagnoses?.length" class="mt-2">
                            <div class="text-[11px] max-md:text-xs font-bold uppercase tracking-wider text-gray-500">Diagnoses</div>
                            <div *ngFor="let d of rec.parsed.diagnoses" class="text-sm text-gray-700">• {{ d.text }}{{ d.code ? ' (' + d.code + ')' : '' }}</div>
                        </div>
                        <div *ngIf="rec.parsed?.medications?.length" class="mt-2">
                            <div class="text-[11px] max-md:text-xs font-bold uppercase tracking-wider text-gray-500">Medications</div>
                            <div *ngFor="let m of rec.parsed.medications" class="flex items-center justify-between gap-2 py-1 border-b border-gray-50 last:border-0">
                                <div class="text-sm text-gray-700 min-w-0">
                                    <span class="font-semibold">{{ m.name }}</span>
                                    <span class="text-gray-500 text-xs"> {{ m.dosage || '' }}{{ m.dosage && m.frequency ? ' • ' : '' }}{{ m.frequency || '' }}</span>
                                </div>
                                <button *ngIf="canMutateSafety" (click)="importExternalMed(rec.id, m)" class="text-xs text-blue-700 border border-blue-200 hover:bg-blue-50 px-2 py-1 rounded shrink-0">Import</button>
                            </div>
                        </div>
                        <div *ngIf="rec.parsed?.observations?.length" class="mt-2">
                            <div class="text-[11px] max-md:text-xs font-bold uppercase tracking-wider text-gray-500">Observations</div>
                            <div *ngFor="let o of rec.parsed.observations" class="text-sm text-gray-700">• {{ o.text }}{{ o.value ? ': ' + o.value : '' }}</div>
                        </div>
                        <div *ngIf="rec.parsed?.allergies?.length" class="mt-2">
                            <div class="text-[11px] max-md:text-xs font-bold uppercase tracking-wider text-gray-500">Allergies noted outside</div>
                            <div *ngFor="let a of rec.parsed.allergies" class="text-sm text-red-700">• {{ a.substance }}</div>
                        </div>
                    </div>
                    <p *ngIf="externalError" class="text-xs text-red-600">{{ externalError }}</p>
                    <p *ngIf="externalNotice" class="text-xs text-gray-600">{{ externalNotice }}</p>
                    <p *ngIf="externalUnavailable" class="text-xs text-gray-600" data-testid="external-unavailable">{{ externalUnavailable }}</p>
                    </ng-container>
                </div>

             </div>
        </div>

      </div>



      <ng-template #identifiersCard>
            <!-- Identifiers (issue #55): every id system on one chart -->
            <div class="bg-white rounded-lg shadow-sm border border-gray-200 p-6">
                <div class="flex items-center justify-between mb-3">
                    <h3 class="font-bold text-gray-800">Identifiers</h3>
                    <span *ngIf="patient?.mrn" class="text-xs font-mono text-gray-500">{{ patient.mrn }}</span>
                </div>
                <div *ngIf="identifiersLoaded && identifiers.length === 0" class="text-xs text-gray-500 mb-3">No identifiers on file beyond the chart MRN.</div>
                <div *ngFor="let ident of identifiers" class="flex items-center gap-2 py-1.5 border-b border-gray-100 last:border-0 text-sm">
                    <span class="text-[10px] max-md:text-xs font-bold uppercase tracking-wider px-1.5 py-0.5 rounded"
                          [ngClass]="ident.is_primary ? 'bg-blue-100 text-blue-700' : 'bg-gray-100 text-gray-600'">
                        {{ ident.system }}
                    </span>
                    <span class="font-mono text-gray-800 truncate flex-1" [title]="ident.value">{{ ident.value }}</span>
                    <span *ngIf="ident.is_primary" class="text-[10px] max-md:text-xs text-blue-600 font-bold">PRIMARY</span>
                    <button *ngIf="canCurateIdentifiers && ident.system !== 'mrn'"
                            (click)="removeIdentifier(ident.id)"
                            class="text-gray-500 hover:text-red-600 text-xs shrink-0" title="Remove identifier">Remove</button>
                    <span *ngIf="ident.system === 'mrn'" class="text-[10px] max-md:text-xs text-gray-500 shrink-0" title="The clinic MRN is the chart identity and cannot be removed">locked</span>
                </div>
                <div *ngIf="canCurateIdentifiers" class="mt-3 pt-3 border-t border-gray-100">
                    <div class="grid grid-cols-2 gap-2">
                        <select [(ngModel)]="identifierForm.system" class="border p-1.5 rounded text-sm outline-none focus:ring-2 focus:ring-blue-500 bg-white">
                            <option *ngFor="let s of identifierSystems" [value]="s">{{ s }}</option>
                        </select>
                        <input [(ngModel)]="identifierForm.value" (ngModelChange)="identifierError = ''"
                               placeholder="Value" class="border p-1.5 rounded text-sm outline-none focus:ring-2 focus:ring-blue-500 font-mono" />
                    </div>
                    <p *ngIf="identifierError" class="text-xs text-red-600 mt-1">{{ identifierError }}</p>
                    <div class="mt-2 flex items-center justify-between">
                        <label class="flex items-center gap-1.5 text-xs text-gray-600">
                            <input type="checkbox" [(ngModel)]="identifierForm.isPrimary" class="checkbox checkbox-xs" />
                            Set as primary
                        </label>
                        <button (click)="addIdentifier()" class="text-xs text-blue-600 border border-blue-200 hover:bg-blue-50 px-2.5 py-1 rounded">Add identifier</button>
                    </div>
                </div>
            </div>
      </ng-template>

      <!-- Edit Patient Modal (Synced with Patient List) -->
      <div *ngIf="showEditModal" appDialog #dlg="appDialog" (appDialogClose)="showEditModal = false" class="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div class="bg-white rounded-lg w-[800px] max-h-[90vh] shadow-xl flex flex-col overflow-hidden">
            
            <!-- Fixed Header -->
            <div class="px-6 py-4 border-b bg-gray-50 flex justify-between items-center">
                <h2 class="text-xl font-bold text-gray-800">Edit Patient Details</h2>
                <button type="button" (click)="dlg.requestClose()" class="dialog-close text-gray-500 hover:text-gray-600" aria-label="Close"><svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" class="w-4 h-4"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18 18 6M6 6l12 12" /></svg></button>
            </div>

            <!-- Scrollable Body -->
            <div class="flex-1 overflow-y-auto p-6">
                <form [formGroup]="patientForm" id="patientForm" (ngSubmit)="savePatient()">
                    
                    <!-- 1. Personal Info -->
                    <div class="mb-6">
                        <h3 class="font-bold text-gray-700 border-b pb-1 mb-3">Personal Information</h3>
                        <div class="grid grid-cols-2 gap-4">
                            
                            <!-- Name -->
                            <div class="col-span-1">
                                <label for="ep-name" class="block text-sm font-medium text-gray-700">Full Name <span class="text-red-600">*</span></label>
                                <input [attr.aria-invalid]="isFieldInvalid('name') || null" [attr.aria-describedby]="isFieldInvalid('name') ? 'ep-name-error' : null" id="ep-name" formControlName="name" placeholder="John Doe" 
                                    class="w-full border p-2 rounded focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none" 
                                    [class.border-red-500]="isFieldInvalid('name')" [class.bg-red-50]="isFieldInvalid('name')">
                                <p *ngIf="isFieldInvalid('name')" id="ep-name-error" role="alert" class="text-xs text-red-600 mt-1">Name is required (min 3 chars, letters only).</p>
                            </div>

                            <!-- Mobile -->
                            <div class="col-span-1">
                                <label for="ep-mobile" class="block text-sm font-medium text-gray-700">Mobile Number <span class="text-red-600">*</span></label>
                                <input [attr.aria-invalid]="isFieldInvalid('mobile') || null" [attr.aria-describedby]="isFieldInvalid('mobile') ? 'ep-mobile-error' : null" id="ep-mobile" formControlName="mobile" type="tel" inputmode="numeric" maxlength="10" placeholder="9876543210"
                                    class="w-full border p-2 rounded focus:ring-2 focus:ring-blue-500 outline-none"
                                    [class.border-red-500]="isFieldInvalid('mobile')" [class.bg-red-50]="isFieldInvalid('mobile')">
                                <p *ngIf="isFieldInvalid('mobile')" id="ep-mobile-error" role="alert" class="text-xs text-red-600 mt-1">Valid 10-digit mobile number required.</p>
                            </div>

                            <!-- DOB & Age Row -->
                            <div class="flex gap-4 col-span-2 items-start">
                                <!-- DOB (First) -->
                                <div class="w-1/3 relative">
                                    <label for="ep-dob" class="block text-sm font-medium text-gray-700">Date of Birth</label>
                                    <app-date-picker inputId="ep-dob" 
                                        formControlName="dob" 
                                        [maxDate]="today"
                                        [minDate]="minDate"
                                        placeholder="Select DOB"
                                        helperText="Auto-calculates Age">
                                    </app-date-picker>
                                    <label class="mt-1 flex items-center gap-1.5 text-xs text-gray-500">
                                        <input type="checkbox" formControlName="dob_estimated" class="checkbox checkbox-xs" />
                                        Approximate date
                                    </label>
                                </div>

                                <!-- Age -->
                                <div class="w-1/4">
                                    <label for="ep-age" class="block text-sm font-medium text-gray-700">Age <span class="text-red-600">*</span></label>
                                    <input [attr.aria-invalid]="isFieldInvalid('age') || null" [attr.aria-describedby]="isFieldInvalid('age') ? 'ep-age-error' : null" id="ep-age" type="number" formControlName="age" min="0" max="110" placeholder="30"
                                        class="w-full border p-2 rounded focus:ring-2 focus:ring-blue-500 outline-none bg-gray-50"
                                        [class.border-red-500]="isFieldInvalid('age')">
                                    <p *ngIf="isFieldInvalid('age')" id="ep-age-error" role="alert" class="text-xs text-red-600 mt-1">Required</p>
                                </div>

                                <!-- Gender -->
                                <div class="w-1/4">
                                    <label for="ep-gender" class="block text-sm font-medium text-gray-700">Gender <span class="text-red-600">*</span></label>
                                    <select [attr.aria-invalid]="isFieldInvalid('gender') || null" [attr.aria-describedby]="isFieldInvalid('gender') ? 'ep-gender-error' : null" id="ep-gender" formControlName="gender" class="w-full border p-2 rounded focus:ring-2 focus:ring-blue-500 outline-none"
                                            [class.border-red-500]="isFieldInvalid('gender')">
                                        <option value="" disabled>Select</option>
                                        <option value="Male">Male</option>
                                        <option value="Female">Female</option>
                                        <option value="Other">Other</option>
                                        <option value="Unknown">Unknown / not stated</option>
                                    </select>
                                    <p *ngIf="isFieldInvalid('gender')" id="ep-gender-error" role="alert" class="text-xs text-red-600 mt-1">Required</p>
                                </div>

                                <!-- Blood Group -->
                                <div class="w-1/6">
                                    <label for="ep-blood_group" class="block text-sm font-medium text-gray-700">Blood</label>
                                    <select id="ep-blood_group" formControlName="blood_group" class="w-full border p-2 rounded">
                                        <option value="">-</option>
                                        <option value="A+">A+</option> <option value="A-">A-</option>
                                        <option value="B+">B+</option> <option value="B-">B-</option>
                                        <option value="O+">O+</option> <option value="O-">O-</option>
                                        <option value="AB+">AB+</option> <option value="AB-">AB-</option>
                                    </select>
                                </div>
                            </div>

                            <div class="col-span-2">
                                <label for="ep-email" class="block text-sm font-medium text-gray-700">Email (Optional)</label>
                                <input [attr.aria-invalid]="isFieldInvalid('email') || null" [attr.aria-describedby]="isFieldInvalid('email') ? 'ep-email-error' : null" id="ep-email" type="email" formControlName="email" placeholder="patient@example.com" class="w-full border p-2 rounded">
                                <p *ngIf="isFieldInvalid('email')" id="ep-email-error" role="alert" class="text-xs text-red-600 mt-1">Invalid email format.</p>
                            </div>
                        </div>
                    </div>

                    <!-- 2. Address Info -->
                    <div class="mb-6">
                        <h3 class="font-bold text-gray-700 border-b pb-1 mb-3">Address Details</h3>
                        <div class="grid grid-cols-2 gap-4">
                            <div class="col-span-2">
                                <label for="ep-address" class="block text-sm font-medium text-gray-700">Full Address <span class="text-red-600">*</span></label>
                                <textarea [attr.aria-invalid]="isFieldInvalid('address') || null" [attr.aria-describedby]="isFieldInvalid('address') ? 'ep-address-error' : null" id="ep-address" formControlName="address" rows="3" placeholder="House No, Street Name, Area"
                                        class="w-full border p-2 rounded focus:ring-2 focus:ring-blue-500 outline-none"
                                        [class.border-red-500]="isFieldInvalid('address')"></textarea>
                                <p *ngIf="isFieldInvalid('address')" id="ep-address-error" role="alert" class="text-xs text-red-600 mt-1">Address is required.</p>
                            </div>
                            
                            <div>
                                <label for="ep-city" class="block text-sm font-medium text-gray-700">City</label>
                                <input id="ep-city" formControlName="city" placeholder="City" class="w-full border p-2 rounded">
                            </div>
                            
                            <div class="flex gap-2">
                                <div class="w-1/2">
                                    <label for="ep-state" class="block text-sm font-medium text-gray-700">State</label>
                                    <input id="ep-state" formControlName="state" class="w-full border p-2 rounded">
                                </div>
                                <div class="w-1/2">
                                    <label for="ep-zip_code" class="block text-sm font-medium text-gray-700">Pincode</label>
                                    <input [attr.aria-invalid]="isFieldInvalid('zip_code') || null" [attr.aria-describedby]="isFieldInvalid('zip_code') ? 'ep-zip_code-error' : null" id="ep-zip_code" formControlName="zip_code" maxlength="6" inputmode="numeric" placeholder="600000"
                                            class="w-full border p-2 rounded focus:ring-2 focus:ring-blue-500 outline-none"
                                            [class.border-red-500]="isFieldInvalid('zip_code')">
                                    <p *ngIf="isFieldInvalid('zip_code')" id="ep-zip_code-error" role="alert" class="text-xs text-red-600 mt-1">Invalid Pincode (6 digits)</p>
                                </div>
                            </div>
                        </div>
                    </div>

                    <!-- 3. Emergency Info -->
                    <div>
                        <h3 class="font-bold text-gray-700 border-b pb-1 mb-3">Emergency Contact</h3>
                        <div class="grid grid-cols-2 gap-4">
                            <div>
                                <label for="ep-emergency_contact_name" class="block text-sm font-medium text-gray-700">Contact Name</label>
                                <input id="ep-emergency_contact_name" formControlName="emergency_contact_name" placeholder="Relative Name" class="w-full border p-2 rounded">
                            </div>

                            <div>
                                <label for="ep-emergency_contact_mobile" class="block text-sm font-medium text-gray-700">Emergency Mobile</label>
                                <input [attr.aria-invalid]="isFieldInvalid('emergency_contact_mobile') || null" [attr.aria-describedby]="isFieldInvalid('emergency_contact_mobile') ? 'ep-emergency_contact_mobile-error' : null" id="ep-emergency_contact_mobile" formControlName="emergency_contact_mobile" type="tel" maxlength="10" placeholder="Mobile Number"
                                    class="w-full border p-2 rounded focus:ring-2 focus:ring-blue-500 outline-none"
                                    [class.border-red-500]="isFieldInvalid('emergency_contact_mobile')">
                                <p *ngIf="isFieldInvalid('emergency_contact_mobile')" id="ep-emergency_contact_mobile-error" role="alert" class="text-xs text-red-600 mt-1">Invalid Mobile Number</p>
                            </div>
                        </div>
                    </div>
                </form>
            </div>
            
            <!-- Fixed Footer -->
            <div class="px-6 py-4 border-t bg-gray-50 flex justify-between items-center">
                <p class="text-xs text-gray-500"><span class="text-red-600">*</span> Required Fields</p>
                <div class="flex gap-2">
                    <button type="button" (click)="showEditModal = false" class="px-4 py-2 text-gray-600 hover:bg-gray-200 rounded border bg-white transition-colors">
                        Cancel
                    </button>
                    <!-- form attribute links this button to the form above -->
                    <button type="submit" form="patientForm" 
                            [disabled]="patientForm.invalid" 
                            class="px-6 py-2 bg-blue-600 text-white font-medium rounded hover:bg-blue-700 disabled:bg-gray-400 disabled:cursor-not-allowed shadow transition-colors">
                        Update Patient
                    </button>
                </div>
            </div>
          </div>
      </div>

      <!-- Merge Charts Modal -->
      <div *ngIf="showMergeModal" appDialog #dlg="appDialog" (appDialogClose)="closeMergeModal()" class="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
        <div class="bg-white rounded-lg shadow-xl w-full max-w-2xl max-h-[90vh] flex flex-col overflow-hidden">
            <div class="px-6 py-4 border-b bg-gray-50 flex justify-between items-center">
                <div>
                    <h2 class="text-lg font-bold text-gray-800">Merge duplicate charts</h2>
                    <p class="text-xs text-gray-500">History moves to the survivor. Reversible from the absorbed chart.</p>
                </div>
                <button type="button" (click)="dlg.requestClose()" class="dialog-close text-gray-500 hover:text-gray-600" aria-label="Close">
                    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" class="w-4 h-4"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18 18 6M6 6l12 12" /></svg>
                </button>
            </div>
            <div class="flex-1 overflow-y-auto p-6 space-y-4">
                <div>
                    <label for="merge-query" class="block text-xs font-bold text-gray-500 uppercase mb-1">Find the other chart</label>
                    <div class="flex gap-2">
                        <input id="merge-query" [(ngModel)]="mergeQuery" (ngModelChange)="searchMergeCandidates()"
                               placeholder="Name, mobile, or MRN" class="flex-1 border p-2 rounded text-sm outline-none focus:ring-2 focus:ring-blue-500" />
                    </div>
                    <div *ngIf="mergeCandidates.length > 0" class="mt-2 border border-gray-200 rounded divide-y max-h-44 overflow-y-auto">
                        <button *ngFor="let c of mergeCandidates" type="button" (click)="selectMergeCandidate(c.patient)"
                                class="w-full text-left px-3 py-2 hover:bg-blue-50 flex justify-between items-center gap-2">
                            <span class="text-sm text-gray-800">{{ c.patient.name }}
                                <span *ngIf="c.patient.mrn" class="font-mono text-xs text-gray-500 ml-1">{{ c.patient.mrn }}</span></span>
                            <span class="text-[11px] max-md:text-xs text-gray-500">{{ c.signals.join(', ') }}</span>
                        </button>
                    </div>
                </div>
                <div *ngIf="mergePreview" class="border border-gray-200 rounded-lg p-4 space-y-3 bg-gray-50/50">
                    <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
                        <label class="border rounded-lg p-3 cursor-pointer bg-white"
                               [ngClass]="mergeSurvivorId === patient?.id ? 'border-blue-500 ring-1 ring-blue-500' : 'border-gray-200'">
                            <input type="radio" name="survivor" class="mr-1" [checked]="mergeSurvivorId === patient?.id" (change)="pickSurvivor(patient?.id)" />
                            <span class="text-sm font-bold text-gray-800">Keep this chart</span>
                            <div class="text-xs text-gray-500">{{ patient?.name }} · <span class="font-mono">{{ patient?.mrn }}</span></div>
                        </label>
                        <label class="border rounded-lg p-3 cursor-pointer bg-white"
                               [ngClass]="mergeSurvivorId === mergePreview.duplicate.id ? 'border-blue-500 ring-1 ring-blue-500' : 'border-gray-200'">
                            <input type="radio" name="survivor" class="mr-1" [checked]="mergeSurvivorId === mergePreview.duplicate.id" (change)="pickSurvivor(mergePreview.duplicate.id)" />
                            <span class="text-sm font-bold text-gray-800">Keep the other chart</span>
                            <div class="text-xs text-gray-500">{{ mergePreview.duplicate.name }} · <span class="font-mono">{{ mergePreview.duplicate.mrn }}</span></div>
                        </label>
                    </div>
                    <div class="text-xs text-gray-600">
                        Moves <span class="font-bold text-gray-800">{{ mergeMoveTotal }} record{{ mergeMoveTotal === 1 ? '' : 's' }}</span>
                        ({{ mergeMoveSummary }}).
                    </div>
                    <div *ngIf="mergePreview.warnings.length > 0" class="rounded border border-red-200 bg-red-50 p-2.5 text-xs text-red-700 space-y-1">
                        <div *ngFor="let w of mergePreview.warnings">{{ w }}</div>
                    </div>
                    <div *ngIf="mergePreviewError" role="alert" class="rounded border border-red-200 bg-red-50 p-2.5 text-xs text-red-700">{{ mergePreviewError }}</div>
                    <input [attr.aria-label]="'Reason (required, audited)' | t" [(ngModel)]="mergeReason" placeholder="Reason (required, audited)"
                           class="w-full border p-2 rounded text-sm outline-none focus:ring-2 focus:ring-blue-500" />
                    <div class="flex justify-end gap-2">
                        <button (click)="closeMergeModal()" class="px-4 py-2 text-sm text-gray-600 hover:bg-gray-100 rounded border bg-white">Cancel</button>
                        <button (click)="confirmMerge()" [disabled]="mergeBusy || !mergeReason.trim()"
                                class="px-4 py-2 text-sm bg-blue-600 text-white font-medium rounded hover:bg-blue-700 disabled:opacity-50">
                            {{ mergeBusy ? 'Merging…' : 'Merge charts' }}
                        </button>
                    </div>
                </div>
            </div>
        </div>
      </div>

      <!-- Visit Detail Modal (Receipt View) -->
      <div *ngIf="showVisitModal" appDialog #dlg="appDialog" (appDialogClose)="closeModal()" class="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4 print-scope-receipt" (click)="closeModal()">
        <div class="bg-white rounded-lg shadow-lg w-full max-w-2xl overflow-hidden flex flex-col max-h-[90vh]" (click)="$event.stopPropagation()">
            <!-- Modal Header -->
            <div class="bg-gray-50 border-b px-6 py-4 flex justify-between items-center">
                <div>
                    <h2 class="text-xl font-bold text-gray-800">Medical Record</h2>
                    <p class="text-sm text-gray-500">{{ selectedVisit?.date | date:'mediumDate' }} • {{ selectedVisit?.doctor_name || 'Dr. ' + (currentUser?.name || '') }}<ng-container *ngIf="selectedVisit?.facility_name"> • {{ selectedVisit?.facility_name }}</ng-container></p>
                </div>
                <button (click)="closeModal()" class="dialog-close text-gray-500 hover:text-gray-600 rounded-full hover:bg-gray-200 w-8 h-8 flex items-center justify-center" aria-label="Close"><svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" class="w-4 h-4"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18 18 6M6 6l12 12" /></svg></button>
            </div>

            <!-- Modal Body (Scrollable) -->
            <div class="p-8 max-md:p-4 overflow-y-auto space-y-6 flex-1 font-serif">
                <!-- Header Info for Print -->
                <div class="flex justify-between items-start border-b pb-6 mb-6">
                    <div>
                        <h1 class="text-2xl font-bold text-gray-900">{{ patient?.name }}</h1>
                        <p class="text-gray-600">{{ patient?.age }} / {{ patient?.gender }}</p>
                    </div>
                     <div class="text-right text-sm text-gray-500">
                        <p>ID: #{{ patient?.id }}</p>
                        <p>{{ patient?.mobile }}</p>
                    </div>
                </div>

                <!-- Diagnosis -->
                <div class="mb-6">
                    <h4 class="text-xs font-bold text-gray-500 uppercase tracking-widest mb-1 font-sans">Diagnosis</h4>
                    <p class="text-lg font-medium text-gray-800">
                        {{ selectedVisit?.diagnosis || 'N/A' }}
                        <span *ngIf="selectedVisit?.diagnosis_type" class="ml-2 px-2 py-0.5 rounded-full bg-blue-100 text-blue-700 text-xs align-middle font-sans">{{ selectedVisit?.diagnosis_type }}</span>
                    </p>
                </div>

                <!-- Symptoms & Observations -->
                <div class="grid grid-cols-2 gap-8 mb-6">
                    <div>
                        <h4 class="text-xs font-bold text-gray-500 uppercase tracking-widest mb-1 font-sans">Symptoms</h4>
                        <p class="text-gray-700 whitespace-pre-line">{{ selectedVisit?.symptoms || '-' }}</p>
                    </div>
                     <div>
                        <h4 class="text-xs font-bold text-gray-500 uppercase tracking-widest mb-1 font-sans">Observations</h4>
                        <p class="text-gray-700 whitespace-pre-line">{{ selectedVisit?.examination_notes || '-' }}</p>
                    </div>
                </div>

                <!-- Encounter Vitals -->
                <div *ngIf="selectedVisit?.vitals && hasVitalsToDisplay(selectedVisit.vitals)" class="mb-6 p-4 bg-blue-50/60 rounded-lg border border-blue-100">
                    <h4 class="text-xs font-bold text-blue-800 uppercase tracking-widest mb-2 font-sans">Encounter Vitals</h4>
                    <div class="flex flex-wrap gap-4 text-sm text-blue-900 font-sans">
                        <span *ngIf="hasBp(selectedVisit.vitals)">BP: <b>{{ selectedVisit.vitals.systolic_bp }}/{{ selectedVisit.vitals.diastolic_bp }} mmHg</b></span>
                        <span *ngIf="isVitalPresent(selectedVisit.vitals.pulse)">Pulse: <b>{{ selectedVisit.vitals.pulse }} bpm</b></span>
                        <span *ngIf="isVitalPresent(selectedVisit.vitals.temperature)">Temp: <b>{{ selectedVisit.vitals.temperature }} {{ selectedVisit.vitals.units?.temperature || '°F' }}</b></span>
                        <span *ngIf="isVitalPresent(selectedVisit.vitals.spo2)">SpO2: <b>{{ selectedVisit.vitals.spo2 }}%</b></span>
                        <span *ngIf="isVitalPresent(selectedVisit.vitals.weight)">Weight: <b>{{ selectedVisit.vitals.weight }} {{ selectedVisit.vitals.units?.weight || 'kg' }}</b></span>
                    </div>
                </div>

                <!-- Prescription Table -->
                <div *ngIf="selectedVisit?.prescription?.length">
                    <h4 class="text-xs font-bold text-gray-500 uppercase tracking-widest mb-2 font-sans">Prescription</h4>
                    <table class="w-full text-sm max-md:text-xs border-collapse">
                        <thead class="bg-gray-50 font-sans text-gray-500 font-bold border-b">
                            <tr>
                                <th class="text-left py-2 px-2 max-md:px-1">{{ 'Medicine' | t }}</th>
                                <th class="text-left py-2 px-2 max-md:px-1">{{ 'Dose' | t }}</th>
                                <th class="text-left py-2 px-2 max-md:px-1">{{ 'Frequency' | t }}</th>
                                <th class="text-left py-2 px-2 max-md:px-1">{{ 'Duration' | t }}</th>
                                <th class="text-left py-2 px-2 max-md:px-1">{{ 'Instructions' | t }}</th>
                            </tr>
                        </thead>
                        <tbody class="divide-y">
                            <tr *ngFor="let item of selectedVisit.prescription">
                                <td class="py-2 px-2 max-md:px-1 font-bold text-gray-800">{{ item.medicine }}</td>
                                <td class="py-2 px-2 max-md:px-1 text-gray-600">{{ item.dosage }}</td>
                                <td class="py-2 px-2 max-md:px-1 text-gray-600">{{ item.frequency }}</td>
                                <td class="py-2 px-2 max-md:px-1 text-gray-600">{{ item.duration }}</td>
                                <td class="py-2 px-2 max-md:px-1 text-gray-500 italic">{{ item.instruction || item.instructions }}</td>
                            </tr>
                        </tbody>
                    </table>
                </div>

                <!-- Footer -->
                 <div class="mt-8 pt-8 border-t flex justify-between items-center text-xs text-gray-500 font-sans">
                    <p>Generated via NalamDesk</p>
                    <p>{{ selectedVisit?.date | date:'medium' }}</p>
                 </div>
            </div>

            <!-- Modal Footer (Actions) -->
            <div class="bg-gray-50 border-t px-6 max-md:px-4 py-4 flex flex-wrap justify-between items-center gap-3 font-sans">
                <button (click)="closeModal()" class="text-gray-600 hover:text-gray-800 font-medium">Close</button>
                <div class="flex flex-wrap justify-end gap-3 max-md:w-full max-md:gap-2">
                    <button type="button" *ngIf="canOpenVisit" (click)="openVisit()" data-testid="open-visit" class="px-4 py-2 bg-white border border-gray-300 rounded font-medium hover:bg-gray-100 transition">
                        {{ 'Open visit' | t }}
                    </button>
                    <button (click)="exportHealthRecord()" class="px-4 py-2 bg-white border border-gray-300 rounded font-medium hover:bg-gray-100 transition">
                        Export Record
                    </button>
                    <button (click)="transferHealthRecord()" [disabled]="transferBusy" *ngIf="canTransfer" class="px-4 py-2 bg-white border border-blue-300 text-blue-700 rounded font-medium hover:bg-blue-50 transition disabled:opacity-50">
                        {{ transferBusy ? 'Sending...' : 'Secure Share' }}
                    </button>

                    <button (click)="linkVisitToHealthId()" [disabled]="linkBusy" *ngIf="canLinkVisit" class="px-4 py-2 bg-white border border-blue-300 text-blue-700 rounded font-medium hover:bg-blue-50 transition disabled:opacity-50">
                        {{ linkBusy ? 'Linking...' : 'Link to Health ID' }}
                    </button>

                    <button (click)="printVisit()" class="px-4 py-2 bg-blue-600 text-white rounded font-bold hover:bg-blue-700 shadow-md transition">
                        Print Record
                    </button>
                </div>
            </div>
        </div>
      </div>

      <!-- Add Allergy Modal -->
      <div *ngIf="showAllergyModal" appDialog #dlg="appDialog" (appDialogClose)="showAllergyModal = false" class="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div class="bg-white rounded-lg w-[500px] max-h-[90vh] shadow-xl flex flex-col overflow-hidden">
              <div class="px-6 py-4 border-b bg-red-50 flex justify-between items-center">
                  <h3 class="font-bold text-red-900">Add Patient Allergy / Intolerance</h3>
                  <button type="button" (click)="dlg.requestClose()" class="dialog-close text-gray-500 hover:text-gray-600" aria-label="Close"><svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" class="w-4 h-4"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18 18 6M6 6l12 12" /></svg></button>
              </div>
              <form [formGroup]="allergyForm" (ngSubmit)="saveAllergy()" class="p-6 space-y-4 overflow-y-auto">
                  <div>
                      <label for="al-substance" class="block text-xs font-bold text-gray-700 uppercase mb-1">Substance / Drug <span class="text-red-600">*</span></label>
                      <input id="al-substance" formControlName="substance" placeholder="e.g. Penicillin, Peanuts, Aspirin" class="w-full border p-2 rounded text-sm outline-none focus:ring-2 focus:ring-red-500">
                  </div>
                  <div class="grid grid-cols-2 gap-3">
                      <div>
                          <label for="al-criticality" class="block text-xs font-bold text-gray-700 uppercase mb-1">Criticality</label>
                          <select id="al-criticality" formControlName="criticality" class="w-full border p-2 rounded text-sm">
                              <option value="low">Low Risk</option>
                              <option value="high">High Risk / Life Threatening</option>
                              <option value="unable-to-assess">Unable to Assess</option>
                          </select>
                      </div>
                      <div>
                          <label for="al-severity" class="block text-xs font-bold text-gray-700 uppercase mb-1">Severity</label>
                          <select id="al-severity" formControlName="severity" class="w-full border p-2 rounded text-sm">
                              <option value="mild">Mild</option>
                              <option value="moderate">Moderate</option>
                              <option value="severe">Severe</option>
                          </select>
                      </div>
                  </div>
                  <div>
                      <label for="al-reaction" class="block text-xs font-bold text-gray-700 uppercase mb-1">Reaction Manifestation</label>
                      <input id="al-reaction" formControlName="reaction" placeholder="e.g. Hives, Anaphylaxis, Rash" class="w-full border p-2 rounded text-sm outline-none focus:ring-2 focus:ring-red-500">
                  </div>
                  <div>
                      <label for="al-notes" class="block text-xs font-bold text-gray-700 uppercase mb-1">Clinical Notes</label>
                      <textarea id="al-notes" formControlName="notes" rows="2" placeholder="Clinical context, previous episodes..." class="w-full border p-2 rounded text-sm outline-none focus:ring-2 focus:ring-red-500"></textarea>
                  </div>
                  <div class="flex justify-end gap-2 pt-2 border-t">
                      <button type="button" (click)="showAllergyModal = false" class="px-4 py-2 border rounded text-gray-600 hover:bg-gray-100 text-sm">Cancel</button>
                      <button type="submit" [disabled]="allergyForm.invalid" class="px-4 py-2 bg-red-600 text-white font-bold rounded hover:bg-red-700 text-sm disabled:opacity-50">Save Allergy</button>
                  </div>
              </form>
          </div>
      </div>

      <!-- Add Condition / Problem Modal -->
      <div *ngIf="showConditionModal" appDialog #dlg="appDialog" (appDialogClose)="showConditionModal = false" class="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div class="bg-white rounded-lg w-[500px] max-h-[90vh] shadow-xl flex flex-col overflow-hidden">
              <div class="px-6 py-4 border-b bg-amber-50 flex justify-between items-center">
                  <h3 class="font-bold text-amber-900">Add Problem / Condition</h3>
                  <button type="button" (click)="dlg.requestClose()" class="dialog-close text-gray-500 hover:text-gray-600" aria-label="Close"><svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" class="w-4 h-4"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18 18 6M6 6l12 12" /></svg></button>
              </div>
              <form [formGroup]="conditionForm" (ngSubmit)="saveCondition()" class="p-6 space-y-4 overflow-y-auto">
                  <div>
                      <label for="pr-condition_name" class="block text-xs font-bold text-gray-700 uppercase mb-1">Problem / Condition Name <span class="text-red-600">*</span></label>
                      <input id="pr-condition_name" formControlName="condition_name" placeholder="e.g. Type 2 Diabetes, Essential Hypertension" class="w-full border p-2 rounded text-sm outline-none focus:ring-2 focus:ring-amber-500">
                  </div>
                  <div class="grid grid-cols-2 gap-3">
                      <div>
                          <label for="pr-code" class="block text-xs font-bold text-gray-700 uppercase mb-1">ICD-10 Code (Optional)</label>
                          <input id="pr-code" formControlName="code" placeholder="e.g. E11.9, I10" class="w-full border p-2 rounded text-sm font-mono uppercase">
                      </div>
                      <div>
                          <label for="pr-clinical_status" class="block text-xs font-bold text-gray-700 uppercase mb-1">Clinical Status</label>
                          <select id="pr-clinical_status" formControlName="clinical_status" class="w-full border p-2 rounded text-sm">
                              <option value="active">Active</option>
                              <option value="recurrence">Recurrence</option>
                              <option value="relapse">Relapse</option>
                              <option value="inactive">Inactive</option>
                              <option value="remission">Remission</option>
                              <option value="resolved">Resolved</option>
                          </select>
                      </div>
                  </div>
                  <div>
                      <label for="pr-onset_date" class="block text-xs font-bold text-gray-700 uppercase mb-1">Onset Date</label>
                      <input id="pr-onset_date" type="date" formControlName="onset_date" class="w-full border p-2 rounded text-sm">
                  </div>
                  <div>
                      <label for="pr-notes" class="block text-xs font-bold text-gray-700 uppercase mb-1">Clinical Notes</label>
                      <textarea id="pr-notes" formControlName="notes" rows="2" placeholder="Onset context, severity, notes..." class="w-full border p-2 rounded text-sm outline-none focus:ring-2 focus:ring-amber-500"></textarea>
                  </div>
                  <div class="flex justify-end gap-2 pt-2 border-t">
                      <button type="button" (click)="showConditionModal = false" class="px-4 py-2 border rounded text-gray-600 hover:bg-gray-100 text-sm">Cancel</button>
                      <button type="submit" [disabled]="conditionForm.invalid" class="px-4 py-2 bg-amber-700 text-white font-bold rounded hover:bg-amber-800 text-sm disabled:opacity-50">Save Problem</button>
                  </div>
              </form>
          </div>
      </div>

      <!-- Add Medication Modal -->
      <div *ngIf="showMedicationModal" appDialog #dlg="appDialog" (appDialogClose)="showMedicationModal = false" class="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div class="bg-white rounded-lg w-[500px] max-h-[90vh] shadow-xl flex flex-col overflow-hidden">
              <div class="px-6 py-4 border-b bg-green-50 flex justify-between items-center">
                  <h3 class="font-bold text-green-900">Add Active Medication</h3>
                  <button type="button" (click)="dlg.requestClose()" class="dialog-close text-gray-500 hover:text-gray-600" aria-label="Close"><svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" class="w-4 h-4"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18 18 6M6 6l12 12" /></svg></button>
              </div>
              <form [formGroup]="medicationForm" (ngSubmit)="saveMedication()" class="p-6 space-y-4 overflow-y-auto">
                  <div>
                      <label for="md-medicine_name" class="block text-xs font-bold text-gray-700 uppercase mb-1">Medicine Name <span class="text-red-600">*</span></label>
                      <input id="md-medicine_name" formControlName="medicine_name" placeholder="e.g. Metformin 500mg, Atorvastatin 20mg" class="w-full border p-2 rounded text-sm outline-none focus:ring-2 focus:ring-green-500">
                  </div>
                  <div class="grid grid-cols-2 gap-3">
                      <div>
                          <label for="md-dosage" class="block text-xs font-bold text-gray-700 uppercase mb-1">Dosage</label>
                          <input id="md-dosage" formControlName="dosage" placeholder="e.g. 500mg, 1 tablet" class="w-full border p-2 rounded text-sm">
                      </div>
                      <div>
                          <label for="md-frequency" class="block text-xs font-bold text-gray-700 uppercase mb-1">Frequency</label>
                          <input id="md-frequency" formControlName="frequency" placeholder="e.g. 1-0-1 After Food, Daily" class="w-full border p-2 rounded text-sm">
                      </div>
                  </div>
                  <div class="grid grid-cols-2 gap-3">
                      <div>
                          <label for="md-start_date" class="block text-xs font-bold text-gray-700 uppercase mb-1">Start Date</label>
                          <input id="md-start_date" type="date" formControlName="start_date" class="w-full border p-2 rounded text-sm">
                      </div>
                      <div>
                          <label for="md-status" class="block text-xs font-bold text-gray-700 uppercase mb-1">Status</label>
                          <select id="md-status" formControlName="status" class="w-full border p-2 rounded text-sm">
                              <option value="active">Active</option>
                              <option value="completed">Completed</option>
                              <option value="stopped">Stopped</option>
                              <option value="on-hold">On Hold</option>
                          </select>
                      </div>
                  </div>
                  <div>
                      <label for="md-notes" class="block text-xs font-bold text-gray-700 uppercase mb-1">Clinical Notes</label>
                      <textarea id="md-notes" formControlName="notes" rows="2" placeholder="Prescribing indication, compliance..." class="w-full border p-2 rounded text-sm outline-none focus:ring-2 focus:ring-green-500"></textarea>
                  </div>
                  <div class="flex justify-end gap-2 pt-2 border-t">
                      <button type="button" (click)="showMedicationModal = false" class="px-4 py-2 border rounded text-gray-600 hover:bg-gray-100 text-sm">Cancel</button>
                      <button type="submit" [disabled]="medicationForm.invalid" class="px-4 py-2 bg-green-700 text-white font-bold rounded hover:bg-green-800 text-sm disabled:opacity-50">Save Medication</button>
                  </div>
              </form>
          </div>
      </div>

      <!-- Health ID (ABHA) modal: strictly voluntary, opened only from the profile card -->
      <app-abha-modal *ngIf="showAbhaModal"
          [patientId]="patientId" [patientName]="patient?.name"
          [workerName]="currentUser?.name || currentUser?.username || ''"
          (close)="showAbhaModal = false"
          (linked)="onAbhaLinked($event)">
      </app-abha-modal>

      <app-reason-dialog
        [open]="showReasonDialog"
        [title]="reasonTitle"
        [message]="reasonMessage"
        [placeholder]="reasonPlaceholder"
        [confirmText]="reasonConfirmText"
        (decided)="onReasonDecided($event)">
      </app-reason-dialog>
    </div>
  `
})
export class PatientDetailsComponent implements OnInit, OnDestroy {
    readonly sealed = isSealedRecords();
    readonly phone = isPhone;
    patientId!: number;
    patient: any;
    loaded = false;
    visits: any[] = [];
    vitals: any;
    currentUser: any;

    // Clinical Safety & Longitudinal Records
    activeTab: 'visits' | 'allergies' | 'conditions' | 'medications' | 'appointments' | 'labs' | 'external' = 'visits';
    safetyContext: any = null;
    allergies: any[] = [];
    conditions: any[] = [];
    medications: any[] = [];
    appointments: any[] = [];

    get sortedAllergies(): any[] {
        return [...(this.safetyContext?.active_allergies || [])]
            .sort((a, b) => Number(this.isHighRiskAllergy(b)) - Number(this.isHighRiskAllergy(a)));
    }

    isHighRiskAllergy(allergy: any): boolean {
        return allergy?.criticality === 'high'
            || allergy?.severity === 'severe'
            || allergy?.severity === 'life-threatening';
    }

    // M3 HIU External Records
    readonly HI_TYPES = ['Prescription', 'DiagnosticReport', 'DischargeSummary', 'OPConsultation', 'ImmunizationRecord', 'WellnessRecord'];
    externalRecords: any[] = [];
    externalConsents: any[] = [];
    loadingExternal = false;
    externalError = '';
    externalNotice = '';
    /** Why sealed records' outside records cannot be shown now: a state, not a fault of this screen. */
    externalUnavailable = '';
    showConsentForm = false;
    /** False in a release built without ABDM: no health ID, outside records or sharing. */
    hasAbdm = false;
    consentBusy = false;
    consentError = '';
    consentForm = { abhaAddress: '', hiTypes: ['Prescription', 'DiagnosticReport'] as string[], dateFrom: '', dateTo: '', doctorId: null as number | null };
    consentDoctors: any[] = [];

    consentChipClass(status: unknown): string {
        switch (String(status || '').toLowerCase()) {
            case 'granted': return 'bg-green-100 text-green-700';
            case 'denied':
            case 'failed': return 'bg-red-100 text-red-700';
            case 'revoked':
            case 'expired': return 'bg-gray-100 text-gray-600';
            default: return 'bg-amber-100 text-amber-800';
        }
    }

    consentTypesText(consent: any): string {
        try {
            const types = typeof consent?.hi_types === 'string' ? JSON.parse(consent.hi_types) : consent?.hi_types;
            if (!Array.isArray(types)) return '';
            // The patient can grant fewer types than were asked for.
            const granted: string[] = consent?.granted_hi_types ?? [];
            return granted.length > 0 && granted.length < types.length
                ? `Granted ${granted.length} of ${types.length}: ${granted.join(', ')}`
                : types.join(', ');
        } catch {
            return '';
        }
    }

    async openExternalTab(): Promise<void> {
        this.activeTab = 'external';
        await this.loadExternal();
        this.watchIfWaiting();
    }

    async refreshTab(): Promise<void> {
        await this.loadData();
        if (this.activeTab === 'external') await this.openExternalTab();
    }

    /** An answer to a waiting request can come at any time, so the tab keeps looking. */
    private watchIfWaiting(): void {
        if (this.externalConsents.some((c) => c.status === 'requested')) this.watchArrivals();
    }

    private arrivals: ReturnType<typeof setInterval> | null = null;

    /** For a few minutes after asking, looks for what other facilities send while the tab is open. */
    private watchArrivals(): void {
        this.stopWatching();
        const until = Date.now() + ARRIVALS_MS;
        this.arrivals = setInterval(() => {
            if (this.activeTab !== 'external' || Date.now() > until) this.stopWatching();
            else void this.loadExternal(true);
        }, ARRIVALS_EVERY_MS);
    }

    private stopWatching(): void {
        if (this.arrivals) clearInterval(this.arrivals);
        this.arrivals = null;
    }

    async loadExternal(quietly = false): Promise<void> {
        if (!this.patientId) return;
        this.loadingExternal = !quietly;
        this.externalError = '';
        this.externalUnavailable = '';
        try {
            const [consents, records] = await Promise.all([
                this.dataService.invoke<any[]>('abdmHiuGetConsents', { patientId: this.patientId }).catch(() => []),
                this.dataService.invoke<any[]>('abdmHiuGetExternalRecords', { patientId: this.patientId }).catch((e) => {
                    // Sealed records' outside records are on our service, or on a clinic computer that may be off.
                    if (this.sealed) this.externalUnavailable = e instanceof Error ? e.message : 'Could not load outside records.';
                    return [];
                })
            ]);
            this.ngZone.run(() => {
                this.externalConsents = consents || [];
                // Says how many were too large to show at once.
                const omitted = (records || []).find((record: any) => record.omitted)?.omitted;
                this.externalRecords = (records || []).filter((record: any) => !record.omitted);
                if (omitted) this.externalNotice = `${omitted} older outside record(s) are too large to show here.`;
                this.loadingExternal = false;
            });
        } catch (e) {
            this.ngZone.run(() => {
                this.loadingExternal = false;
                this.externalError = e instanceof Error ? e.message : 'Could not load outside records.';
            });
        }
    }

    toggleHiType(type: string): void {
        const selected = this.consentForm.hiTypes;
        this.consentForm.hiTypes = selected.includes(type)
            ? selected.filter((t) => t !== type)
            : [...selected, type];
    }

    /** Opens or closes the request form, filled in with what the chart already knows. */
    async toggleConsentForm(): Promise<void> {
        this.showConsentForm = !this.showConsentForm;
        if (!this.showConsentForm) return;
        // Rebuilt on each opening, so nothing carries over from another chart.
        this.consentForm = {
            abhaAddress: this.patient?.abha_address || '', hiTypes: ['Prescription', 'DiagnosticReport'],
            dateFrom: '', dateTo: '', doctorId: null
        };
        const doctors = await this.dataService.invoke<any[]>('getDoctors').catch(() => []);
        this.ngZone.run(() => {
            this.consentDoctors = doctors || [];
            const known = (id: unknown) => this.consentDoctors.find((d) => Number(d.id) === Number(id))?.id ?? null;
            const lastSeenBy = (this.visits || []).find((v: any) => known(v.doctor_id) !== null)?.doctor_id;
            this.consentForm.doctorId = known(this.currentUser?.id) ?? known(lastSeenBy)
                ?? (this.consentDoctors.length === 1 ? this.consentDoctors[0].id : null);
        });
    }

    async requestExternalConsent(): Promise<void> {
        this.consentError = '';
        const address = this.consentForm.abhaAddress.trim() || this.patient?.abha_address || '';
        if (!address) {
            this.consentError = 'A health ID address is required.';
            return;
        }
        if (this.consentForm.hiTypes.length === 0) {
            this.consentError = 'Select at least one record type.';
            return;
        }
        this.consentBusy = true;
        try {
            await this.dataService.invoke('abdmHiuRequestConsent', {
                patientId: this.patientId,
                abhaAddress: address,
                hiTypes: this.consentForm.hiTypes,
                dateFrom: this.consentForm.dateFrom || null,
                dateTo: this.consentForm.dateTo || null,
                doctorId: this.consentForm.doctorId
            });
            this.ngZone.run(() => {
                this.showConsentForm = false;
                this.consentForm = { abhaAddress: '', hiTypes: ['Prescription', 'DiagnosticReport'], dateFrom: '', dateTo: '', doctorId: null };
                this.consentBusy = false;
            });
            await this.loadExternal();
            this.watchIfWaiting();
        } catch (e) {
            this.ngZone.run(() => {
                this.consentBusy = false;
                this.consentError = e instanceof Error ? e.message : 'Could not send the request.';
            });
        }
    }

    async fetchExternal(consentId: number): Promise<void> {
        this.externalError = '';
        this.externalNotice = '';
        try {
            const result: any = await this.dataService.invoke('abdmHiuFetchRecords', { consentId });
            // Through ABDM, each facility sends its records later.
            if (typeof result?.requested === 'number') {
                this.externalNotice = `Asked ${result.requested} ${result.requested === 1 ? 'facility' : 'facilities'} for records. They appear here as they arrive.`;
                if (this.sealed) this.watchArrivals();
            }
            await this.loadExternal();
        } catch (e) {
            this.externalError = e instanceof Error ? e.message : 'Could not fetch records.';
        }
    }

    async clearExternalCache(): Promise<void> {
        const confirmed = await this.dialogService.open({
            title: 'Clear outside records?',
            message: `Cached records from other facilities will be permanently removed from ${this.sealed ? 'every device of your organisation' : 'this device'}.`,
            type: 'confirm',
            confirmText: 'Clear',
            cancelText: 'Keep'
        });
        if (!confirmed) return;
        try {
            await this.dataService.invoke('abdmHiuClearExternalRecords', { patientId: this.patientId });
            await this.loadExternal();
        } catch (e) {
            await this.dialogService.open({
                title: 'Clear failed',
                message: e instanceof Error ? e.message : 'Could not clear the cache.',
                type: 'error'
            });
        }
    }

    /**
     * Imports one outside medication into the active list through the same
     * allergy-conflict gate as prescribing: a conflict needs an explicit
     * override, recorded in the audit trail.
     */
    async importExternalMed(recordId: number, med: any): Promise<void> {
        const name = String(med?.name || '').trim();
        if (!name) return;
        const attempt = async (overrideReason?: string) => this.dataService.invoke('abdmHiuImportMedication', {
            patientId: this.patientId,
            medicine_name: name,
            dosage: med?.dosage || '',
            frequency: med?.frequency || '',
            source: `Outside record #${recordId}`,
            ...(overrideReason ? { overrideReason } : {})
        });
        try {
            await attempt();
            await this.loadData();
        } catch (e) {
            const message = e instanceof Error ? e.message : 'Could not import the medication.';
            if (!message.includes('conflicting')) {
                await this.dialogService.open({ title: 'Import failed', message, type: 'error' });
                return;
            }
            const confirmed = await this.dialogService.open({
                title: 'Allergy conflict',
                message: `${message} Import anyway? The override will be recorded.`,
                type: 'confirm',
                confirmText: 'Import with override',
                cancelText: 'Cancel'
            });
            if (!confirmed) return;
            try {
                await attempt(`Clinician override on import despite known allergy`);
                await this.loadData();
            } catch (retryError) {
                await this.dialogService.open({
                    title: 'Import failed',
                    message: retryError instanceof Error ? retryError.message : 'Could not import.',
                    type: 'error'
                });
            }
        }
    }

    // Modal State
    showVisitModal = false;
    selectedVisit: any = null;
    showAbhaModal = false;

    // Audited reason dialog: archive + entered-in-error share one prompt.
    showReasonDialog = false;
    reasonTitle = '';
    reasonMessage = '';
    reasonPlaceholder = 'Why is this happening?';
    reasonConfirmText = 'Confirm';
    private pendingReasonAction: { kind: 'archive-patient' | 'visit' | 'allergy' | 'condition' | 'medication'; id: number } | null = null;

    /** A health ID setup for this patient was closed part way. */
    get abhaUnfinished(): boolean {
        return !!this.abhaDrafts?.get(this.patientId, this.currentUser?.name || this.currentUser?.username || '');
    }

    onAbhaLinked(link: { abhaAddress: string; abhaName: string }): void {
        if (this.patient) {
            this.patient = { ...this.patient, abha_address: link.abhaAddress, abha_name: link.abhaName };
        }
        void this.loadIdentifiers();
    }

    // Edit Patient Modal
    showEditModal = false;
    patientForm!: FormGroup;

    // Merge duplicate charts (doctor/admin)
    showMergeModal = false;
    mergeQuery = '';
    mergeCandidates: any[] = [];
    mergePreview: any = null;
    mergePreviewError = '';
    mergeSurvivorId: number | null = null;
    mergeReason = '';
    mergeBusy = false;

    // Clinical Modals
    showAllergyModal = false;
    allergyForm!: FormGroup;

    showConditionModal = false;
    conditionForm!: FormGroup;

    showMedicationModal = false;
    medicationForm!: FormGroup;

    // Standard AG Grid tables (shared-table, cf. Settings Users/Audit tabs)
    // Safety-record mutation (allergies, problems, medications, visit history)
    // is a doctor/admin action; other roles get read-only grids.
    get canMutateSafety(): boolean {
        return this.currentUser?.role === 'doctor' || this.currentUser?.role === 'admin';
    }

    private denySafetyMutation(): boolean {
        if (this.canMutateSafety) return false;
        void this.dialogService.open({
            title: 'Not permitted',
            message: 'Only doctors and admins can modify clinical safety records.',
            type: 'warning'
        });
        return true;
    }
    private fmtDate(value: any): string {
        return value ? new DatePipe('en-US').transform(value, 'mediumDate') || '-' : '-';
    }

    private escHtml(value: unknown): string {
        const map: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
        return String(value ?? '').replace(/[&<>"']/g, (c) => map[c]);
    }

    private statusChip(text: string, active: boolean, activeClasses: string): string {
        const label = this.escHtml(text || 'active').toUpperCase();
        const classes = active ? activeClasses : 'bg-gray-100 text-gray-600';
        return `<span class="px-2 py-0.5 rounded uppercase text-[10px] max-md:text-xs font-bold ${classes}">${label}</span>`;
    }

    private deleteActionHtml(): string {
        return `<button data-action="delete" title="Delete" class="text-gray-500 hover:text-red-600 text-xs hover:bg-red-50 p-1.5 rounded"><svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor" class="w-4 h-4"><path stroke-linecap="round" stroke-linejoin="round" d="m14.74 9-.346 9m-4.788 0L9.26 9m9.968-3.21c.342.052.682.107 1.022.166m-1.022-.165L18.16 19.673a2.25 2.25 0 0 1-2.244 2.077H8.084a2.25 2.25 0 0 1-2.244-2.077L4.772 5.79m14.456 0a48.108 48.108 0 0 0-3.478-.397m-12 .562c.34-.059.68-.114 1.022-.165m0 0a48.11 48.11 0 0 1 3.478-.397m7.5 0v-.916c0-1.18-.91-2.164-2.09-2.201a51.964 51.964 0 0 0-3.32 0c-1.18.037-2.09 1.022-2.09 2.201v.916m7.5 0a48.667 48.667 0 0 0-7.5 0" /></svg></button>`;
    }

    visitColumnDefs: ColDef[] = [
        {
            headerName: 'Date', field: 'date', flex: 1, minWidth: 130,
            valueFormatter: (params: any) => this.fmtDate(params.value)
        },
        {
            headerName: 'Diagnosis', field: 'diagnosis', flex: 2, minWidth: 220,
            cellRenderer: (params: any) => {
                const v = params.data;
                if (!v) return '';
                const type = v.diagnosis_type
                    ? `<span class="ml-2 px-1.5 py-0.5 rounded bg-gray-100 text-gray-600 border border-gray-200 text-[10px] max-md:text-xs">${this.escHtml(v.diagnosis_type)}</span>`
                    : '';
                return `<span class="font-bold text-gray-800">${this.escHtml(v.diagnosis || 'No Diagnosis')}</span>${type}`;
            }
        },
        {
            // Visits from several facilities: say where each happened (shown only then).
            colId: 'facility', headerName: 'Facility', field: 'facility_name', flex: 1, minWidth: 130, hide: true,
            valueGetter: (params: any) => params.data?.facility_name || params.data?.facility_code || ''
        },
        {
            headerName: 'Rx Items', flex: 1, minWidth: 100,
            valueGetter: (params: any) => params.data?.prescription?.length || 0,
            cellRenderer: (params: any) => `<span class="text-gray-600">${params.value} items</span>`
        },
        {
            headerName: 'Actions', flex: 1, minWidth: 170, sortable: false, filter: false,
            cellClass: 'flex items-center justify-end',
            cellRenderer: () => `<button data-action="view" class="text-blue-600 hover:text-blue-800 font-medium text-xs border border-blue-200 hover:border-blue-400 bg-blue-50 px-3 py-1 rounded mr-2">View</button>${this.deleteActionHtml()}`,
            onCellClicked: (params: any) => {
                const action = (params.event?.target as HTMLElement)?.closest?.('[data-action]')?.getAttribute('data-action');
                if (action === 'view') this.viewVisit(params.data);
                else if (action === 'delete' && !this.denySafetyMutation()) this.deleteVisit(params.data.id);
            }
        }
    ];


    /** Shows the Facility column only when the history spans more than one facility. */
    private showVisitFacility(visits: any[]): void {
        const multi = new Set(visits.map(v => v?.facility_id).filter(id => id != null)).size > 1;
        this.visitColumnDefs = this.visitColumnDefs.map(c => c.colId === 'facility' ? { ...c, hide: !multi } : c);
    }

    allergyColumnDefs: ColDef[] = [
        {
            headerName: 'Substance', field: 'substance', flex: 1.5, minWidth: 180,
            cellRenderer: (params: any) => {
                const a = params.data;
                if (!a) return '';
                const notes = a.notes ? `<span class="block text-xs font-normal text-gray-500">${this.escHtml(a.notes)}</span>` : '';
                return `<span class="font-bold text-gray-800">${this.escHtml(a.substance)}</span>${notes}`;
            }
        },
        {
            headerName: 'Criticality', field: 'criticality', flex: 1, minWidth: 130,
            cellRenderer: (params: any) => {
                const c = params.value || 'low';
                const classes = c === 'high'
                    ? 'bg-red-100 text-red-800 border-red-200'
                    : c === 'low'
                        ? 'bg-amber-100 text-amber-800 border-amber-200'
                        : 'bg-gray-100 text-gray-700 border-gray-200';
                return `<span class="px-2 py-0.5 rounded border uppercase text-[10px] max-md:text-xs font-semibold ${classes}">${this.escHtml(c)}</span>`;
            }
        },
        {
            headerName: 'Severity & Reaction', flex: 1.5, minWidth: 180,
            valueGetter: (params: any) => `${params.data?.severity || '-'}${params.data?.reaction ? ' ' + params.data.reaction : ''}`,
            cellRenderer: (params: any) => {
                const a = params.data;
                if (!a) return '';
                const reaction = a.reaction ? `<span class="text-xs text-gray-500 block">${this.escHtml(a.reaction)}</span>` : '';
                return `<span class="capitalize font-medium text-gray-600">${this.escHtml(a.severity || '-')}</span>${reaction}`;
            }
        },
        {
            headerName: 'Status', field: 'status', flex: 1, minWidth: 120,
            cellRenderer: (params: any) => this.statusChip(params.value, params.value === 'active', 'bg-red-100 text-red-800')
        },
        {
            headerName: 'Actions', flex: 0.6, minWidth: 100, sortable: false, filter: false,
            cellClass: 'flex items-center justify-end',
            cellRenderer: () => this.deleteActionHtml(),
            onCellClicked: (params: any) => { if (!this.denySafetyMutation()) this.deleteAllergy(params.data.id); }
        }
    ];

    conditionColumnDefs: ColDef[] = [
        {
            headerName: 'Problem / Condition', field: 'condition_name', flex: 1.5, minWidth: 200,
            cellRenderer: (params: any) => {
                const c = params.data;
                if (!c) return '';
                const notes = c.notes ? `<span class="block text-xs font-normal text-gray-500">${this.escHtml(c.notes)}</span>` : '';
                return `<span class="font-bold text-gray-800">${this.escHtml(c.condition_name)}</span>${notes}`;
            }
        },
        {
            headerName: 'ICD-10 Code', field: 'code', flex: 1, minWidth: 130,
            cellRenderer: (params: any) => `<span class="font-mono text-xs text-gray-600">${this.escHtml(params.value || '-')}</span>`
        },
        {
            headerName: 'Status', field: 'clinical_status', flex: 1, minWidth: 130,
            cellRenderer: (params: any) => this.statusChip(params.value, params.value === 'active', 'bg-amber-100 text-amber-800')
        },
        {
            headerName: 'Onset Date', field: 'onset_date', flex: 1, minWidth: 130,
            valueFormatter: (params: any) => params.value ? this.fmtDate(params.value) : '-',
            cellRenderer: (params: any) => `<span class="text-xs text-gray-600">${this.escHtml(params.value ? this.fmtDate(params.value) : '-')}</span>`
        },
        {
            headerName: 'Actions', flex: 0.6, minWidth: 100, sortable: false, filter: false,
            cellClass: 'flex items-center justify-end',
            cellRenderer: () => this.deleteActionHtml(),
            onCellClicked: (params: any) => { if (!this.denySafetyMutation()) this.deleteCondition(params.data.id); }
        }
    ];

    medicationColumnDefs: ColDef[] = [
        {
            headerName: 'Medication', field: 'medicine_name', flex: 1.5, minWidth: 200,
            cellRenderer: (params: any) => {
                const m = params.data;
                if (!m) return '';
                const notes = m.notes ? `<span class="block text-xs font-normal text-gray-500">${this.escHtml(m.notes)}</span>` : '';
                return `<span class="font-bold text-gray-800">${this.escHtml(m.medicine_name)}</span>${notes}`;
            }
        },
        {
            headerName: 'Dosage & Frequency', flex: 1.5, minWidth: 180,
            valueGetter: (params: any) => `${params.data?.dosage || '-'} ${params.data?.frequency ? '(' + params.data.frequency + ')' : ''}`,
            cellRenderer: (params: any) => {
                const m = params.data;
                if (!m) return '';
                const freq = m.frequency ? `<span class="text-gray-500 ml-1">(${this.escHtml(m.frequency)})</span>` : '';
                return `<span class="text-xs text-gray-700 font-medium">${this.escHtml(m.dosage || '-')}</span>${freq}`;
            }
        },
        {
            headerName: 'Status', field: 'status', flex: 1, minWidth: 120,
            cellRenderer: (params: any) => this.statusChip(params.value, params.value === 'active', 'bg-green-100 text-green-800')
        },
        {
            headerName: 'Duration', flex: 1, minWidth: 150,
            valueGetter: (params: any) => `${params.data?.start_date || '-'}${params.data?.end_date ? ' to ' + params.data.end_date : ''}`,
            cellRenderer: (params: any) => `<span class="text-xs text-gray-600">${this.escHtml(params.value)}</span>`
        },
        {
            headerName: 'Actions', flex: 0.6, minWidth: 100, sortable: false, filter: false,
            cellClass: 'flex items-center justify-end',
            cellRenderer: () => this.deleteActionHtml(),
            onCellClicked: (params: any) => { if (!this.denySafetyMutation()) this.deleteMedication(params.data.id); }
        }
    ];


    constructor(
        private route: ActivatedRoute,
        private router: Router,
        private ngZone: NgZone,
        private fb: FormBuilder,
        private dataService: DataService,
        private authService: AuthService,
        private dialogService: DialogService,
        @Optional() readonly doctorPick?: DoctorPickService,
        @Optional() readonly profileService?: PracticeProfileService,
        @Optional() private readonly abhaDrafts?: AbhaDraftService
    ) {
        this.initForm();
        this.initClinicalForms();
    }

    get today(): string {
        return localDateISO();
    }

    get minDate(): string {
        const d = new Date();
        d.setFullYear(d.getFullYear() - 110);
        return localDateISO(d);
    }

    isFieldInvalid(field: string): boolean {
        const control = this.patientForm.get(field);
        return !!(control && control.invalid && (control.dirty || control.touched));
    }

    initForm() {
        this.patientForm = this.fb.group({
            id: [null],
            uuid: [null],
            name: ['', [Validators.required, Validators.minLength(3)]],
            mobile: ['', [Validators.required, Validators.pattern(/^[0-9]{10}$/)]],
            age: [null, [Validators.required, Validators.min(0), Validators.max(110)]],
            gender: ['', Validators.required],
            address: ['', [Validators.required]],
            // Extended fields
            dob: [null],
            dob_estimated: [false],
            blood_group: [''],
            email: ['', Validators.email],
            emergency_contact_name: [''],
            emergency_contact_mobile: ['', Validators.pattern(/^[0-9]{10}$/)],
            street: [''],
            city: [''],
            state: [''],
            zip_code: ['', [Validators.pattern(/^[0-9]{6}$/)]],
            insurance_provider: [''],
            policy_number: ['']
        });

        // Auto-calculate DOB from Age
        this.patientForm.get('age')?.valueChanges.subscribe(age => {
            if (age && !this.patientForm.get('dob')?.dirty) {
                const date = new Date();
                date.setFullYear(date.getFullYear() - age);
                this.patientForm.patchValue({ dob: localDateISO(date) }, { emitEvent: false });
            }
        });

        // Auto-calculate Age from DOB
        this.patientForm.get('dob')?.valueChanges.subscribe(dob => {
            if (dob) {
                const birthDate = new Date(dob);
                const today = new Date();
                let age = today.getFullYear() - birthDate.getFullYear();
                const m = today.getMonth() - birthDate.getMonth();
                if (m < 0 || (m === 0 && today.getDate() < birthDate.getDate())) {
                    age--;
                }
                this.patientForm.patchValue({ age: age }, { emitEvent: false });
            }
        });
    }

    initClinicalForms() {
        this.allergyForm = this.fb.group({
            id: [null],
            patient_id: [null],
            substance: ['', [Validators.required, Validators.minLength(2)]],
            reaction: [''],
            severity: ['moderate'],
            criticality: ['low'],
            verification_status: ['confirmed'],
            status: ['active'],
            notes: ['']
        });

        this.conditionForm = this.fb.group({
            id: [null],
            patient_id: [null],
            condition_name: ['', [Validators.required, Validators.minLength(2)]],
            code: [''],
            category: ['problem-list-item'],
            clinical_status: ['active'],
            onset_date: [''],
            notes: ['']
        });

        this.medicationForm = this.fb.group({
            id: [null],
            patient_id: [null],
            medicine_name: ['', [Validators.required, Validators.minLength(2)]],
            dosage: [''],
            frequency: [''],
            status: ['active'],
            start_date: [''],
            end_date: [''],
            notes: ['']
        });
    }

    ngOnDestroy() {
        finishPrint();
        this.stopWatching();
    }

    ngOnInit() {
        void abdmAvailable(this.dataService).then((found) => this.ngZone.run(() => { this.hasAbdm = found; }));
        this.currentUser = this.authService.getUser();
        // A records notification opens the chart on its External tab.
        this.route.queryParamMap?.subscribe(query => { if (query.get('tab') === 'external') this.activeTab = 'external'; });
        this.route.params.subscribe(params => {
            this.stopWatching();
            const id = +params['id'];
            if (id !== this.patientId) this.clearChart();
            this.patientId = id;
            this.loadData();
        });
    }

    /** One patient's chart must never stand under the next one's name while that one loads. */
    private clearChart(): void {
        this.loaded = this.identifiersLoaded = false;
        this.patient = this.vitals = this.safetyContext = null;
        this.visits = [];
        this.allergies = [];
        this.conditions = [];
        this.medications = [];
        this.appointments = [];
        this.identifiers = [];
    }

    async loadData() {
        const patientId = this.patientId;
        try {
            const [patient, visits, vitals, safetyContext, appointments] = await Promise.all([
                this.dataService.invoke<any>('getPatientById', patientId),
                this.dataService.invoke<any[]>('getVisits', patientId),
                this.dataService.invoke<any>('getVitals', patientId),
                this.dataService.invoke<any>('getPatientSafetyContext', patientId).catch(() => null),
                this.dataService.invoke<any[]>('getAppointmentsByPatient', patientId).catch(() => [])
            ]);
            if (patientId !== this.patientId) return;

            this.ngZone.run(() => {
                this.patient = patient;
                this.visits = visits || [];
                this.showVisitFacility(this.visits);
                this.vitals = vitals;
                this.safetyContext = safetyContext;
                this.allergies = safetyContext?.allergies || [];
                this.conditions = safetyContext?.conditions || [];
                this.medications = safetyContext?.medications || [];
                this.appointments = appointments || [];
                this.loaded = true;
            });
            await this.loadIdentifiers();
        } catch (e) {
            console.error('Failed to load patient details', e);
            this.ngZone.run(() => { if (patientId === this.patientId) this.loaded = true; });
        }
    }

    /** Upcoming bookings (active states, soonest first). */
    get upcomingAppointments(): any[] {
        return (this.appointments || [])
            .filter((a: any) => ['proposed', 'booked', 'confirmed', 'arrived'].includes(String(a.status || '')))
            .sort((x: any, y: any) => String(x.date || '').localeCompare(String(y.date || '')) || String(x.time || '').localeCompare(String(y.time || '')));
    }

    /** Past bookings (terminals, most recent first). */
    get pastAppointments(): any[] {
        return (this.appointments || [])
            .filter((a: any) => ['fulfilled', 'cancelled', 'no-show'].includes(String(a.status || '')))
            .sort((x: any, y: any) => String(y.date || '').localeCompare(String(x.date || '')) || String(y.time || '').localeCompare(String(x.time || '')));
    }

    // Flexible identifiers (issue #55). Nurses read; curation is a
    // desk action (doctor/receptionist/admin), matching the IPC grants.
    identifiers: any[] = [];
    identifiersLoaded = false;
    readonly identifierSystems = [...IDENTIFIER_SYSTEMS];
    identifierForm = { system: 'abha-number', value: '', isPrimary: false };
    identifierError = '';

    get canCurateIdentifiers(): boolean {
        return ['doctor', 'receptionist', 'admin'].includes(this.currentUser?.role);
    }

    async loadIdentifiers(): Promise<void> {
        const patientId = this.patientId;
        try {
            const rows = await this.dataService.invoke<any[]>('getIdentifiers', patientId);
            if (patientId !== this.patientId) return;
            this.ngZone.run(() => { this.identifiers = rows || []; this.identifiersLoaded = true; });
        } catch (e) {
            console.error('Failed to load identifiers', e);
            this.ngZone.run(() => { if (patientId === this.patientId) this.identifiersLoaded = true; });
        }
    }

    async addIdentifier(): Promise<void> {
        const value = (this.identifierForm.value || '').trim();
        try {
            validateIdentifier(this.identifierForm.system, value);
        } catch (e) {
            this.identifierError = e instanceof Error ? e.message : 'Invalid identifier.';
            return;
        }
        try {
            await this.dataService.invoke('saveIdentifier', {
                patientId: this.patientId,
                system: this.identifierForm.system,
                value,
                isPrimary: this.identifierForm.isPrimary
            });
            this.identifierForm = { system: 'abha-number', value: '', isPrimary: false };
            this.identifierError = '';
            await this.loadIdentifiers();
        } catch (e) {
            this.identifierError = e instanceof Error ? e.message : 'Could not save the identifier.';
        }
    }

    async removeIdentifier(id: number): Promise<void> {
        try {
            await this.dataService.invoke('deleteIdentifier', id);
            await this.loadIdentifiers();
        } catch (e) {
            this.identifierError = e instanceof Error ? e.message : 'Could not remove the identifier.';
        }
    }

    startingConsult = false;

    async startConsult() {
        if (this.startingConsult) return;
        this.startingConsult = true;
        try {
            let doctorId: number | undefined;
            let attributionReason: string | undefined;
            if (this.currentUser?.role === 'admin') {
                const doctors = await this.dataService.invoke<any[]>('getDoctors').catch(() => []);
                if (!doctors || doctors.length === 0) {
                    await this.dialogService.open({
                        title: 'No responsible doctor',
                        message: 'No active doctor on file. An admin consultation needs a licensed practitioner attached.',
                        type: 'warning'
                    });
                    return;
                }
                // Explicit pick with a recorded reason (KB-1): never silently
                // attribute to the first doctor on file.
                const picked = this.doctorPick
                    ? await this.doctorPick.request(doctors)
                    : (doctors[0]?.id != null ? { id: doctors[0].id, reason: SOLE_PRACTITIONER_REASON } : null);
                if (picked == null) return;
                doctorId = picked.id;
                attributionReason = picked.reason;
            }

            let queue = await this.dataService.invoke<any[]>('getQueue');
            let queueEntry = queue.find(item => item.patient_id === this.patientId);
            if (!queueEntry) {
                await this.dataService.invoke('addToQueue', { patientId: this.patientId, priority: 1 });
                queue = await this.dataService.invoke<any[]>('getQueue');
                queueEntry = queue.find(item => item.patient_id === this.patientId);
            }
            if (!queueEntry) throw new Error('Queue entry was not created');

            const encounter = queueEntry.active_encounter_id
                ? await this.dataService.invoke<any>('resumeConsultation', { encounterId: queueEntry.active_encounter_id })
                : await this.dataService.invoke<any>('beginConsultation', {
                    patientId: this.patientId,
                    queueEntryId: queueEntry.id,
                    startRequestId: newRequestId(),
                    ...(doctorId ? { doctorId } : {}),
                    ...(attributionReason ? { attributionReason } : {})
                });
            this.router.navigate(['/visit', this.patientId], {
                state: { isConsulting: true, encounterId: encounter.id }
            });
        } catch (e) {
            console.error('Failed to start consultation', e);
            await this.dialogService.open({
                title: 'Error',
                message: e instanceof Error && e.message
                    ? `Failed to start consultation: ${e.message}`
                    : 'Failed to start consultation',
                type: 'error'
            });
        } finally {
            this.startingConsult = false;
        }
    }

    viewVisit(visit: any) {
        this.selectedVisit = visit;
        this.showVisitModal = true;
    }

    closeModal() {
        this.showVisitModal = false;
        this.selectedVisit = null;
    }

    /** Only doctors and admins can correct a visit, so only they are sent to it. */
    get canOpenVisit(): boolean {
        return ['doctor', 'admin'].includes(this.currentUser?.role) && !!this.selectedVisit?.id
            && this.selectedVisit.status !== 'in-progress';
    }

    openVisit() {
        if (!this.canOpenVisit) return;
        const intent = { visitId: this.selectedVisit.id, mode: 'view' };
        void this.router.navigate(['/visit', this.patient.id], { queryParams: intent, state: intent });
    }

    printVisit() {
        preparePrint(documentName('Visit', this.patient?.name, fileDate(this.selectedVisit?.date)));
        window.print();
    }

    // The visit's license snapshot is the durable authorship record: it holds
    // the practitioner's identity exactly as it was when the encounter was
    // signed, even if their account details changed afterwards.
    private practitionerForExport(visit: any, user: any, hprId?: string): { id: any; name: string; licenseNumber?: string; specialty?: string; registryId?: string } {
        const attachRegistry = (entry: { id: any; name: string; licenseNumber?: string; specialty?: string }) =>
            hprId ? { ...entry, registryId: hprId } : entry;
        try {
            const snapshot = visit.doctor_license_snapshot ? JSON.parse(visit.doctor_license_snapshot) : null;
            if (snapshot?.name) {
                return attachRegistry({
                    id: visit.doctor_id || user.id, name: snapshot.name,
                    licenseNumber: snapshot.license_number, specialty: snapshot.specialty
                });
            }
        } catch { /* fall through to the live record below */ }
        const sameAuthor = !user.id || !visit.doctor_id || Number(user.id) === Number(visit.doctor_id);
        if (sameAuthor) {
            return attachRegistry({
                id: visit.doctor_id || user.id, name: visit.doctor_name || user.name || 'Doctor',
                licenseNumber: user.license_number, specialty: user.specialty
            });
        }
        return attachRegistry({ id: visit.doctor_id, name: visit.doctor_name || 'Doctor' });
    }

    // Resolves the registry ID that belongs to the visit's own doctor: the
    // doctor's own record first; the deployment default only when the single
    // doctor on file IS the visit's author (verified by id match, so a
    // deactivated author's record can never inherit another doctor's ID);
    // otherwise omitted rather than misattributed.
    private resolveVisitHprId(visit: any, doctors: any[], deploymentHprId?: string): string | undefined {
        const match = (doctors || []).find((d: any) => Number(d?.id) === Number(visit?.doctor_id));
        if (match?.abdm_hpr_id) return String(match.abdm_hpr_id);
        const activeDoctors = (doctors || []).filter((d: any) => d && Number(d.id) > 0);
        if (deploymentHprId && activeDoctors.length === 1
            && Number(activeDoctors[0].id) === Number(visit?.doctor_id)) {
            return deploymentHprId;
        }
        return undefined;
    }

    buildHealthRecordJson(clinicName = 'NalamDesk Clinic', registry?: { hfrId?: string; hprId?: string }) {
        const visit: any = this.selectedVisit || {};
        const patient: any = this.patient || {};
        // Historical authorship comes from the visit's own license snapshot,
        // frozen at signing time — never from whoever is exporting today.
        // The registry HPR ID identifies the same practitioner in the
        // national registry; it is deployment-level, not encounter-level.
        const practitioner = this.practitionerForExport(visit, this.currentUser || {}, registry?.hprId);
        const units = visit.vitals?.units || {};
        const { bundle, warnings } = buildOpConsultRecord({
            patient: {
                id: patient.id, name: patient.name, mobile: patient.mobile,
                age: patient.age, gender: patient.gender, dob: patient.dob,
                address: patient.address, abhaAddress: patient.abha_address
            },
            practitioner,
            clinic: { name: clinicName, registryId: registry?.hfrId || undefined },
            encounter: {
                id: visit.id, date: visit.date, diagnosis: visit.diagnosis,
                diagnosisType: visit.diagnosis_type, symptoms: visit.symptoms,
                examinationNotes: visit.examination_notes,
                careContextRef: visit.care_context_ref || null
            },
            prescriptions: (visit.prescription || []).map((item: any) => ({
                medicine: item.medicine, dosage: item.dosage, route: item.route,
                frequency: item.frequency, duration: item.duration,
                instruction: item.instruction || item.instructions
            })),
            allergies: (this.allergies || []).map((a: any) => ({
                substance: a.substance, criticality: a.criticality,
                severity: a.severity, reaction: a.reaction, status: a.status
            })),
            conditions: (this.conditions || []).map((c: any) => ({
                name: c.condition_name, code: c.code,
                status: c.clinical_status, onsetDate: c.onset_date
            })),
            vitals: visit.vitals ? {
                systolic_bp: visit.vitals.systolic_bp, diastolic_bp: visit.vitals.diastolic_bp,
                pulse: visit.vitals.pulse, temperature: visit.vitals.temperature,
                temperatureUnits: units.temperature, spo2: visit.vitals.spo2,
                weight: visit.vitals.weight, weightUnits: units.weight,
                height: visit.vitals.height
            } : null
        });
        return { json: JSON.stringify(bundle, null, 2), warnings };
    }

    async exportHealthRecord() {
        if (!this.selectedVisit) return;
        const settings = await this.dataService.invoke<any>('getPublicSettings').catch(() => null);
        const clinicName = settings?.clinic_name || 'NalamDesk Clinic';
        const abdm = await this.dataService.invoke<any>('abdmGetConfig').catch(() => null);
        const doctors = await this.dataService.invoke<any[]>('getDoctors').catch(() => []);
        const { json, warnings } = this.buildHealthRecordJson(clinicName, {
            hfrId: abdm?.hfr_id || undefined,
            hprId: this.resolveVisitHprId(this.selectedVisit, doctors || [], abdm?.hpr_id || undefined)
        });
        if (warnings.length > 0) {
            await this.dialogService.open({
                title: 'Exported with notes',
                message: warnings.join('\n'),
                type: 'info'
            });
        }
        if (typeof URL.createObjectURL === 'function') {
            const blob = new Blob([json], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const anchor = document.createElement('a');
            anchor.href = url;
            anchor.download = `health-record-${this.selectedVisit.id || 'visit'}.json`;
            anchor.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
        }
    }

    transferBusy = false;

    // Mirrors the doctor/admin gate on the transfer handler: roles that
    // would only ever see Forbidden never see the button.
    get canTransfer(): boolean {
        return this.hasAbdm && (this.currentUser?.role === 'doctor' || this.currentUser?.role === 'admin');
    }

    linkBusy = false;

    // A finished visit with a care context, for a patient with a linked
    // health ID, can be offered to the patient's health app.
    get canLinkVisit(): boolean {
        return this.canTransfer && !!this.selectedVisit?.care_context_ref && !!this.patient?.abha_address;
    }

    async linkVisitToHealthId() {
        if (!this.selectedVisit || this.linkBusy) return;
        this.linkBusy = true;
        try {
            await this.dataService.invoke('abdmHipLinkVisit', { visitId: this.selectedVisit.id });
            await this.dialogService.open({
                title: 'Linking sent',
                message: 'ABDM will add this visit to the patient\'s health app.',
                type: 'success'
            });
        } catch (e) {
            await this.dialogService.open({
                title: 'Linking failed',
                message: e instanceof Error ? e.message : 'Could not link this visit.',
                type: 'error'
            });
        } finally {
            this.linkBusy = false;
        }
    }

    // Encrypts the current receipt bundle for the configured recipient and
    // pushes it. Without a live endpoint the transfer loopbacks on-device
    // and the dialog says so — nothing silently pretends to leave.
    async transferHealthRecord() {
        if (!this.selectedVisit || this.transferBusy) return;
        this.transferBusy = true;
        try {
            const settings = await this.dataService.invoke<any>('getPublicSettings').catch(() => null);
            const clinicName = settings?.clinic_name || 'NalamDesk Clinic';
            const abdm = await this.dataService.invoke<any>('abdmGetConfig').catch(() => null);
            if (!abdm?.has_recipient_key) {
                await this.dialogService.open({
                    title: 'No recipient key',
                    message: 'Add a recipient public key under Settings → ABDM → Secure Transfer first.',
                    type: 'warning'
                });
                return;
            }
            const { json, warnings } = this.buildHealthRecordJson(clinicName, {
                hfrId: abdm?.hfr_id || undefined,
                hprId: this.resolveVisitHprId(
                    this.selectedVisit,
                    await this.dataService.invoke<any[]>('getDoctors').catch(() => []) || [],
                    abdm?.hpr_id || undefined)
            });
            if (warnings.length > 0) {
                await this.dialogService.open({
                    title: 'Exported with notes',
                    message: warnings.join('\n'),
                    type: 'info'
                });
            }
            const receipt: any = await this.dataService.invoke('abdmTransferBundle', {
                bundle: JSON.parse(json)
            });
            await this.dialogService.open({
                title: receipt?.status === 'delivered' ? 'Record sent' : 'Test transfer complete',
                message: receipt?.status === 'delivered'
                    ? `Encrypted record delivered (${receipt.bytes} bytes).`
                    : 'No live endpoint is configured, so the encrypted record looped back on this device for testing.',
                type: 'success'
            });
        } catch (e) {
            await this.dialogService.open({
                title: 'Transfer failed',
                message: e instanceof Error ? e.message : 'Could not send the record.',
                type: 'error'
            });
        } finally {
            this.transferBusy = false;
        }
    }

    deleteVisit(visitId: number) {
        this.pendingReasonAction = { kind: 'visit', id: visitId };
        this.reasonTitle = 'Mark visit entered-in-error';
        this.reasonMessage = 'The visit stays in history with this reason. Active encounters cannot be marked.';
        this.reasonPlaceholder = 'Why was this visit entered in error?';
        this.reasonConfirmText = 'Mark entered-in-error';
        this.showReasonDialog = true;
    }

    askArchivePatient(): void {
        this.pendingReasonAction = { kind: 'archive-patient', id: this.patientId };
        this.reasonTitle = 'Archive chart';
        this.reasonMessage = 'Archiving hides this chart from lists and counts. The record stays openable directly. This is audited.';
        this.reasonPlaceholder = 'Why is this chart being archived?';
        this.reasonConfirmText = 'Archive';
        this.showReasonDialog = true;
    }

    async unarchivePatient(): Promise<void> {
        try {
            await this.dataService.invoke('unarchivePatient', this.patientId);
            await this.loadData();
        } catch (e) {
            await this.dialogService.open({
                title: 'Restore failed',
                message: e instanceof Error ? e.message : 'Could not restore the chart.',
                type: 'error'
            });
        }
    }

    async onReasonDecided(reason: string | null): Promise<void> {
        this.showReasonDialog = false;
        const action = this.pendingReasonAction;
        this.pendingReasonAction = null;
        if (!reason || !action) return;
        try {
            if (action.kind === 'archive-patient') {
                await this.dataService.invoke('archivePatient', { id: action.id, reason });
                await this.loadData();
            } else if (action.kind === 'visit') {
                await this.dataService.invoke('markVisitEnteredInError', { id: action.id, reason });
                await this.loadData();
            } else if (action.kind === 'allergy') {
                await this.dataService.invoke('deleteAllergy', { id: action.id, reason });
                await this.loadData();
            } else if (action.kind === 'condition') {
                await this.dataService.invoke('deleteCondition', { id: action.id, reason });
                await this.loadData();
            } else if (action.kind === 'medication') {
                await this.dataService.invoke('deleteMedication', { id: action.id, reason });
                await this.loadData();
            }
        } catch (e) {
            await this.dialogService.open({
                title: 'Error',
                message: e instanceof Error ? e.message : 'Could not complete the action.',
                type: 'error'
            });
        }
    }

    deletePatient() {
        this.askArchivePatient();
    }

    goBack() {
        this.router.navigate(['/patients']);
    }

    get displayAge(): string {
        if (!this.patient) return '—';
        return deriveAge(this.patient.dob, this.patient.dob_estimated, this.patient.age).label;
    }

    goToPatient(id: number): void {
        void this.router.navigate(['/patients', id]);
    }

    openMergeModal(): void {
        this.mergeQuery = '';
        this.mergeCandidates = [];
        this.mergePreview = null;
        this.mergePreviewError = '';
        this.mergeSurvivorId = this.patient?.id ?? null;
        this.mergeReason = '';
        this.mergeBusy = false;
        this.showMergeModal = true;
    }

    closeMergeModal(): void {
        this.showMergeModal = false;
        this.mergePreview = null;
        this.mergePreviewError = '';
    }

    async searchMergeCandidates(): Promise<void> {
        const q = (this.mergeQuery || '').trim();
        if (q.length < 2 || !this.patient) {
            this.mergeCandidates = [];
            return;
        }
        try {
            const rows = await this.dataService.invoke<any[]>('findDuplicateCandidates', {
                name: q, mobile: q, mrn: q, excludeId: this.patient.id
            });
            this.mergeCandidates = rows || [];
        } catch (e) {
            console.error(e);
            this.mergeCandidates = [];
        }
    }

    async selectMergeCandidate(other: any): Promise<void> {
        if (!this.patient || !other) return;
        this.mergeSurvivorId = this.patient.id;
        await this.loadMergePreview(other.id);
    }

    async pickSurvivor(id: number | null | undefined): Promise<void> {
        if (id == null || !this.mergePreview) return;
        this.mergeSurvivorId = Number(id);
        await this.loadMergePreview(
            this.mergeSurvivorId === this.patient?.id
                ? this.mergePreview.duplicate.id
                : this.patient!.id
        );
    }

    private otherIdForPreview(): number | null {
        if (!this.mergePreview || this.mergeSurvivorId == null) return null;
        return this.mergeSurvivorId === this.patient?.id
            ? this.mergePreview.duplicate.id
            : this.patient!.id;
    }

    async loadMergePreview(otherId: number): Promise<void> {
        if (!this.patient) return;
        const survivorId = this.mergeSurvivorId ?? this.patient.id;
        const duplicateId = survivorId === this.patient.id ? otherId : this.patient.id;
        this.mergePreviewError = '';
        try {
            this.mergePreview = await this.dataService.invoke<any>('previewPatientMerge', {
                survivorId, duplicateId
            });
        } catch (e) {
            this.mergePreview = null;
            this.mergePreviewError = e instanceof Error ? e.message : 'Could not preview this merge.';
        }
    }

    get mergeMoveTotal(): number {
        const counts = this.mergePreview?.counts || {};
        return Object.values(counts).reduce((sum: number, n: any) => sum + (Number(n) || 0), 0);
    }

    get mergeMoveSummary(): string {
        const counts = this.mergePreview?.counts || {};
        return Object.entries(counts)
            .filter(([, n]) => Number(n) > 0)
            .map(([table, n]) => `${n} ${table}`)
            .join(', ') || 'no linked records';
    }

    async confirmMerge(): Promise<void> {
        if (!this.mergePreview || this.mergeSurvivorId == null || !this.mergeReason.trim() || this.mergeBusy) return;
        const otherId = this.otherIdForPreview();
        if (otherId == null) return;
        const duplicateId = this.mergeSurvivorId === this.patient?.id ? otherId : this.patient!.id;
        const confirmed = await this.dialogService.open({
            title: 'Merge these charts?',
            message: `History moves to chart #${this.mergeSurvivorId}. The absorbed chart stays reachable and the merge is reversible.`,
            type: 'confirm',
            confirmText: 'Merge charts',
            cancelText: 'Cancel'
        });
        if (!confirmed) return;
        this.mergeBusy = true;
        try {
            await this.dataService.invoke('mergePatients', {
                survivorId: this.mergeSurvivorId, duplicateId, reason: this.mergeReason.trim()
            });
            this.closeMergeModal();
            if (duplicateId === this.patient?.id) {
                void this.router.navigate(['/patients', this.mergeSurvivorId]);
            } else {
                await this.loadData();
            }
        } catch (e) {
            this.mergePreviewError = e instanceof Error ? e.message : 'Could not merge these charts.';
        } finally {
            this.mergeBusy = false;
        }
    }

    async unmergeChart(): Promise<void> {
        if (!this.patient?.merged_into) return;
        const confirmed = await this.dialogService.open({
            title: 'Unmerge this chart?',
            message: 'Its history moves back and the merge link is cleared. The merge stays in the audit trail.',
            type: 'confirm',
            confirmText: 'Unmerge',
            cancelText: 'Keep merged'
        });
        if (!confirmed) return;
        try {
            await this.dataService.invoke('unmergePatients', this.patient.id);
            await this.loadData();
        } catch (e) {
            await this.dialogService.open({
                title: 'Unmerge failed',
                message: e instanceof Error ? e.message : 'Could not unmerge.',
                type: 'error'
            });
        }
    }

    openEditModal() {
        if (this.patient) {
            this.patientForm.patchValue(this.patient);
            this.showEditModal = true;
        }
    }

    async savePatient() {
        if (this.patientForm.invalid) {
            this.patientForm.markAllAsTouched();
            return;
        }
        try {
            await this.dataService.invoke('savePatient', this.patientForm.value);
            this.showEditModal = false;
            this.loadData();
            this.dialogService.open({
                title: 'Success',
                message: 'Patient updated successfully.',
                type: 'success'
            });
        } catch (e) {
            console.error(e);
            this.dialogService.open({
                title: 'Error',
                message: 'Failed to update patient.',
                type: 'error'
            });
        }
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

    openAddAllergyModal() {
        this.allergyForm.reset({
            patient_id: this.patientId,
            substance: '',
            reaction: '',
            severity: 'moderate',
            criticality: 'low',
            verification_status: 'confirmed',
            status: 'active',
            notes: ''
        });
        this.showAllergyModal = true;
    }

    async saveAllergy() {
        if (this.allergyForm.invalid) {
            this.allergyForm.markAllAsTouched();
            return;
        }
        try {
            await this.dataService.invoke('saveAllergy', {
                ...this.allergyForm.value,
                patient_id: this.patientId
            });
            this.showAllergyModal = false;
            await this.loadData();
        } catch (e) {
            console.error('Failed to save allergy', e);
            this.dialogService.open({
                title: 'Error',
                message: 'Failed to save allergy record.',
                type: 'error'
            });
        }
    }

    deleteAllergy(id: number) {
        this.pendingReasonAction = { kind: 'allergy', id };
        this.reasonTitle = 'Mark allergy entered-in-error';
        this.reasonMessage = 'The row stays in history with this reason for audit.';
        this.reasonPlaceholder = 'Why was this allergy entered in error?';
        this.reasonConfirmText = 'Mark entered-in-error';
        this.showReasonDialog = true;
    }

    openAddConditionModal() {
        this.conditionForm.reset({
            patient_id: this.patientId,
            condition_name: '',
            code: '',
            category: 'problem-list-item',
            clinical_status: 'active',
            onset_date: '',
            notes: ''
        });
        this.showConditionModal = true;
    }

    async saveCondition() {
        if (this.conditionForm.invalid) {
            this.conditionForm.markAllAsTouched();
            return;
        }
        try {
            await this.dataService.invoke('saveCondition', {
                ...this.conditionForm.value,
                patient_id: this.patientId
            });
            this.showConditionModal = false;
            await this.loadData();
        } catch (e) {
            console.error('Failed to save condition', e);
            this.dialogService.open({
                title: 'Error',
                message: 'Failed to save condition record.',
                type: 'error'
            });
        }
    }

    deleteCondition(id: number) {
        this.pendingReasonAction = { kind: 'condition', id };
        this.reasonTitle = 'Mark condition entered-in-error';
        this.reasonMessage = 'The row stays in history with this reason for audit.';
        this.reasonPlaceholder = 'Why was this condition entered in error?';
        this.reasonConfirmText = 'Mark entered-in-error';
        this.showReasonDialog = true;
    }

    openAddMedicationModal() {
        this.medicationForm.reset({
            patient_id: this.patientId,
            medicine_name: '',
            dosage: '',
            frequency: '',
            status: 'active',
            start_date: '',
            end_date: '',
            notes: ''
        });
        this.showMedicationModal = true;
    }

    async saveMedication() {
        if (this.medicationForm.invalid) {
            this.medicationForm.markAllAsTouched();
            return;
        }
        try {
            await this.dataService.invoke('saveMedication', {
                ...this.medicationForm.value,
                patient_id: this.patientId
            });
            this.showMedicationModal = false;
            await this.loadData();
        } catch (e) {
            console.error('Failed to save medication', e);
            this.dialogService.open({
                title: 'Error',
                message: 'Failed to save medication record.',
                type: 'error'
            });
        }
    }

    deleteMedication(id: number) {
        this.pendingReasonAction = { kind: 'medication', id };
        this.reasonTitle = 'Mark medication entered-in-error';
        this.reasonMessage = 'The row stays in history with this reason for audit.';
        this.reasonPlaceholder = 'Why was this medication entered in error?';
        this.reasonConfirmText = 'Mark entered-in-error';
        this.showReasonDialog = true;
    }
}
