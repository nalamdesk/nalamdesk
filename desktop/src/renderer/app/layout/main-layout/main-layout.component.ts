import { Component, ViewChild, ElementRef, NgZone, OnInit, OnDestroy, HostListener } from '@angular/core';
import { CloudOfferService } from '../../services/cloud-offer.service';
import { CommonModule } from '@angular/common';
import { NavigationEnd, NavigationStart, RouterOutlet, RouterModule, Router } from '@angular/router';
import { Subscription } from 'rxjs';
import { DialogService } from '../../shared/services/dialog.service';
import { DoctorPickService } from '../../shared/services/doctor-pick.service';
import { UnsavedWorkService } from '../../shared/services/unsaved-work.service';
import { AuthService } from '../../services/auth.service';
import { QueueCountService } from '../../shared/services/queue-count.service';
import { BILLING_ROLES } from '../../guards/billing.guard';
import { resolveShortcut, shortcutList, ShortcutAction, ShortcutInfo } from '../../shared/services/shortcuts';
import { RuntimeService } from '../../services/runtime.service';
import { ServerConnectionService } from '../../services/server-connection.service';
import { TourService } from '../../shared/services/tour.service';
import { TourOverlayComponent } from '../../shared/components/tour-overlay/tour-overlay.component';
import { FacilitySwitcherComponent } from '../../shared/components/facility-switcher/facility-switcher.component';
import { TranslatePipe } from '../../i18n/t.pipe';
import { LanguagePickerComponent } from '../../i18n/language-picker.component';
import { InstallService } from '../../shared/services/install.service';
import { InstallHelpComponent } from '../../shared/components/install-help/install-help.component';
import { DialogDirective } from '../../shared/directives/dialog.directive';
import { NotificationBellComponent } from '../../shared/components/notification-bell/notification-bell.component';
import { BottomNavComponent } from '../bottom-nav/bottom-nav.component';
import { isPhone } from '../../shared/phone';
import { SealedIdentityComponent } from '../../shared/components/sealed-identity.component';
import { isSealedRecords } from '../../services/sealed-mode';
import { roleLabel } from '../../services/facility.service';

/** Whether focusing this element brings up a phone's keyboard. */
function isTextEntry(target: EventTarget | null): boolean {
  const el = target as HTMLInputElement | null;
  if (!el?.tagName) return false;
  if (el.tagName === 'TEXTAREA' || el.isContentEditable) return true;
  return el.tagName === 'INPUT' && !['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'file', 'color', 'date', 'time'].includes(el.type);
}

@Component({
  selector: 'app-main-layout',
  standalone: true,
  imports: [CommonModule, RouterOutlet, RouterModule, TourOverlayComponent, FacilitySwitcherComponent, NotificationBellComponent, TranslatePipe, LanguagePickerComponent, InstallHelpComponent, DialogDirective, BottomNavComponent, SealedIdentityComponent],
  template: `
    <div class="drawer lg:drawer-open font-sans">
      <input #drawerCheckbox id="main-drawer" type="checkbox" class="drawer-toggle" (change)="onDrawerToggle(drawerCheckbox.checked)" />
      
      <div class="drawer-content flex flex-col min-h-screen bg-gray-100">
        <!-- Window Title Bar Spacer REMOVED to fix white space issue -->
        <!-- <div class="w-full h-8 bg-white flex-none sticky top-0 z-50" style="-webkit-app-region: drag"></div> -->

        <!-- Header -->
        <div class="navbar bg-white shadow-sm sticky top-0 z-30 h-16 border-b border-gray-200" [class.hidden]="ownHeading">
          <!-- Phones have More in the bottom bar; the button returns where the bar is hidden. -->
          <div class="flex-none lg:hidden" [class.max-md:hidden]="showBottomNav">
            <label for="main-drawer" aria-label="open sidebar" class="btn btn-square btn-ghost">
              <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" class="inline-block w-6 h-6 stroke-current"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 6h16M4 12h16M4 18h16"></path></svg>
            </label>
          </div>
          <div class="flex-1 px-4 flex items-center gap-3">
             <!-- Mobile Logo -->
             <div class="w-8 h-8 rounded overflow-hidden lg:hidden bg-transparent">
                <img src="assets/logo.png" alt="NalamDesk" class="w-full h-full object-cover transform scale-125" />
             </div>
            <div class="text-sm breadcrumbs">
              <ul>
                <li class="font-medium text-blue-800">{{ currentRouteName | t }}</li>
              </ul>
            </div>
          </div>
          <div class="flex-none gap-4 px-4">
             <app-facility-switcher></app-facility-switcher>
             <app-notification-bell></app-notification-bell>
             @if (sealed) {
               <div class="hidden md:flex items-center gap-3">
                 @defer { <app-sealed-identity></app-sealed-identity> }
                 <div class="hidden text-right leading-tight xl:block">
                   <div class="text-sm font-semibold text-gray-800">{{ currentUser?.name }}</div>
                   <div class="text-xs text-gray-500">{{ roleName }}</div>
                 </div>
               </div>
             }
                <!-- Local IP Indicator (Enterprise Style) -->
                 <div *ngIf="runtime.lanAccessUrl" class="hidden md:flex items-center gap-2 bg-blue-50/50 px-3 py-1.5 rounded-full border border-blue-100 hover:bg-blue-50 transition-colors group">
                    <span class="relative flex h-2 w-2">
                      <span class="animate-ping absolute inline-flex h-full w-full rounded-full bg-green-400 opacity-75"></span>
                      <span class="relative inline-flex rounded-full h-2 w-2 bg-green-500"></span>
                    </span>
                    <span class="font-mono text-xs text-blue-800 font-semibold tracking-wide">{{ runtime.lanAccessUrl }}</span>
                    
                    <!-- Copy Button -->
                    <button class="btn btn-circle btn-xs btn-ghost text-blue-400 hover:text-blue-700 hover:bg-blue-100/50 min-h-0 h-5 w-5 ml-1" 
                            (click)="copyIp()" 
                            [title]="isCopied ? 'Copied!' : 'Copy Address'">
                        <svg *ngIf="!isCopied" xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>
                        <span *ngIf="isCopied" class="text-[10px] max-md:text-xs font-bold text-green-700">✓</span>
                    </button>
                 </div>

                 <!-- Theme Toggle (Simplified for now) -->
                 <div class="dropdown dropdown-end">
                    <div tabindex="0" role="button" class="btn btn-ghost btn-circle avatar placeholder">
                      <div class="bg-blue-800 text-white rounded-full w-10">
                        <span class="text-sm font-bold">{{ getUserInitials() }}</span>
                      </div>
                    </div>
    
                    <!-- Add closeDrawer() to dropdown links too just in case -->
                    <ul tabindex="0" class="mt-3 z-[1] p-2 shadow-menu menu menu-sm dropdown-content bg-white rounded-box w-52">
                      <li><a routerLink="/profile" (click)="closeDrawer()">{{ 'Change password' | t }}</a></li>
                      <li><a (click)="retakeTour(); closeDrawer()">{{ 'Take a product tour' | t }}</a></li>
                      <li *ngIf="install?.offered()"><a (click)="openInstallHelp()" data-testid="install-menu">{{ 'Install on this phone' | t }}</a></li>
                      <li *ngIf="currentUser?.role === 'admin'"><a routerLink="/settings" (click)="closeDrawer()">{{ 'Manage Profile' | t }}</a></li>
                      <li *ngIf="currentUser?.role === 'admin'"><a routerLink="/settings" (click)="closeDrawer()">{{ 'Settings' | t }}</a></li>
                      <li><a class="text-red-600" (click)="logout()">{{ 'Logout' | t }}</a></li>
                      <li class="px-3 py-2"><app-language-picker></app-language-picker></li>
                    </ul>
                 </div>
          </div>
        </div>

        <!-- Main Content -->
        <!-- Global Layout: Parent is overflow-hidden, Child views MUST handle scrolling -->
        <main class="flex-1 h-full w-full overflow-hidden relative flex flex-col">
           <router-outlet></router-outlet>
           <app-tour-overlay></app-tour-overlay>
        </main>

        <app-bottom-nav *ngIf="showBottomNav" [queueCount]="queueCount"></app-bottom-nav>
      </div> 
      
      <!-- Sidebar -->
      <div class="drawer-side z-40">
        <label for="main-drawer" aria-label="close sidebar" class="drawer-overlay"></label> 
        <ul class="menu p-4 w-72 min-h-full bg-white text-gray-800 border-r border-gray-200 gap-1">
          <!-- Logo Area -->
          <li class="mb-6 mt-2">
            <div class="flex items-center gap-3 px-2 hover:bg-transparent">
              <div class="w-10 h-10 rounded-xl overflow-hidden flex items-center justify-center bg-transparent relative group">
                 <div class="absolute inset-0 bg-blue-50 group-hover:bg-blue-100 transition-colors"></div>
                 <img src="assets/icon.png" alt="NalamDesk" class="w-[140%] h-[140%] max-w-none object-cover transform scale-125" />
              </div>
              <div>
                <div class="font-bold text-lg leading-tight tracking-tight text-blue-900">NalamDesk</div>
                <div class="text-xs text-gray-500 font-medium tracking-wide">PRACTICE</div>
              </div>
            </div>
          </li>

          <!-- Navigation Items -->
          <li class="menu-title px-2 uppercase tracking-wider font-bold text-[11px] max-md:text-xs text-gray-500 mt-2">{{ 'Menu' | t }}</li>
          
          <li>
            <a routerLink="/dashboard" routerLinkActive="active" class="group" (click)="closeDrawer()">
              <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="group-active:text-white"><rect width="7" height="9" x="3" y="3" rx="1"/><rect width="7" height="5" x="14" y="3" rx="1"/><rect width="7" height="9" x="14" y="12" rx="1"/><rect width="7" height="5" x="3" y="16" rx="1"/></svg>
              {{ 'Dashboard' | t }}
            </a>
          </li>
          <li *ngIf="sealed && currentUser?.role === 'admin'">
            <a routerLink="/getting-started" routerLinkActive="active" class="group" (click)="closeDrawer()">
              <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 11l3 3 8-8"/><path d="M20 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h9"/></svg>
              {{ 'Getting started' | t }}
            </a>
          </li>
          
          <li class="menu-title px-2 uppercase tracking-wider font-bold text-[11px] max-md:text-xs text-gray-500 mt-4">{{ 'Patient Management' | t }}</li>

          <li>
            <a routerLink="/queue" routerLinkActive="active" #queueRla="routerLinkActive" class="group" (click)="closeDrawer()">
               <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="8" height="4" x="8" y="2" rx="1" ry="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><path d="M12 11h4"/><path d="M12 16h4"/><path d="M8 11h.01"/><path d="M8 16h.01"/></svg>
              {{ 'Queue' | t }}
              <span *ngIf="queueCount > 0" class="badge badge-sm ml-auto border-0 font-bold"
                    [ngClass]="queueRla.isActive ? 'bg-white/25 text-white' : 'bg-blue-100 text-blue-700'">{{ queueCount }}</span>
            </a>
          </li>
          <li>
            <a routerLink="/queue-history" routerLinkActive="active" class="group" (click)="closeDrawer()">
              <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l4 2"/></svg>
              Queue History
            </a>
          </li>
          <li *ngIf="!server?.demo() && cloudOffer?.booking()">
            <a routerLink="/online-booking" routerLinkActive="active" class="group" (click)="closeDrawer()">
               <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/></svg>
              {{ 'Online Booking' | t }}
            </a>
          </li>
          <li>
            <a routerLink="/appointments" routerLinkActive="active" class="group" (click)="closeDrawer()">
               <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect><line x1="16" y1="2" x2="16" y2="6"></line><line x1="8" y1="2" x2="8" y2="6"></line><line x1="3" y1="10" x2="21" y2="10"></line></svg>
              {{ 'Appointments' | t }}
            </a>
          </li>
          <li>
            <a routerLink="/follow-ups" routerLinkActive="active" class="group" (click)="closeDrawer()">
              <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 7.5V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h3.5"/><path d="M16 2v4"/><path d="M8 2v4"/><path d="M3 10h5"/><path d="M17.5 17.5 16 16.3V14"/><circle cx="16" cy="16" r="6"/></svg>
              Follow-ups
            </a>
          </li>
          <li>
            <a routerLink="/pharmacy" routerLinkActive="active" class="group" (click)="closeDrawer()">
              <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m10.5 20.5 10-10a4.95 4.95 0 1 0-7-7l-10 10a4.95 4.95 0 1 0 7 7Z"/><path d="m8.5 8.5 7 7"/></svg>
              Pharmacy
            </a>
          </li>
          <li>
            <a routerLink="/patients" routerLinkActive="active" class="group" (click)="closeDrawer()">
              <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>
              {{ 'Patients' | t }}
            </a>
          </li>
          <li>
            <a routerLink="/visits" routerLinkActive="active" class="group" (click)="closeDrawer()">
              <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 2v2"/><path d="M5 2v2"/><path d="M5 3H4a2 2 0 0 0-2 2v4a6 6 0 0 0 12 0V5a2 2 0 0 0-2-2h-1"/><path d="M8 15a6 6 0 0 0 12 0v-3"/><circle cx="20" cy="10" r="2"/></svg>
              {{ 'Visits' | t }}
            </a>
          </li>
          <li *ngIf="canSeeBilling">
            <a routerLink="/payments" routerLinkActive="active" class="group" (click)="closeDrawer()">
              <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z"/><path d="M8 7h8"/><path d="M8 11h8"/><path d="M8 15h5"/></svg>
              {{ 'Payments' | t }}
            </a>
          </li>

           <li class="menu-title px-2 uppercase tracking-wider font-bold text-[11px] max-md:text-xs text-gray-500 mt-4" *ngIf="currentUser?.role === 'admin'">{{ 'System' | t }}</li>

          <li *ngIf="currentUser?.role === 'admin'">
            <a routerLink="/reports" routerLinkActive="active" class="group" (click)="closeDrawer()">
              <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3v16a2 2 0 0 0 2 2h16"/><path d="M18 17V9"/><path d="M13 17V5"/><path d="M8 17v-3"/></svg>
              Reports
            </a>
          </li>
          <li *ngIf="currentUser?.role === 'admin'">
            <a routerLink="/settings" routerLinkActive="active" class="group" (click)="closeDrawer()">
              <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.38a2 2 0 0 0-.73-2.73l-.15-.1a2 2 0 0 1-1-1.72v-.51a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/></svg>
              {{ 'Settings' | t }}
            </a>
          </li>
        </ul>
      </div>
    </div>
    
    <!-- Keyboard shortcuts help (press ?) -->
    <div *ngIf="showShortcuts" appDialog (appDialogClose)="showShortcuts = false" class="fixed inset-0 z-[110] flex items-center justify-center p-4"
         role="dialog" aria-modal="true" aria-label="Keyboard shortcuts" data-testid="shortcuts-help">
      <div class="fixed inset-0 bg-black/50" (click)="showShortcuts = false"></div>
      <div class="relative bg-white rounded-xl shadow-xl w-full max-w-sm p-6">
        <h2 class="text-lg font-semibold text-gray-800 mb-4">Keyboard shortcuts</h2>
        <dl class="space-y-2 text-sm">
          <div *ngFor="let s of shortcuts" class="flex justify-between gap-4">
            <dt class="text-gray-600">{{ s.label }}</dt>
            <dd><kbd class="kbd kbd-sm">{{ s.keys }}</kbd></dd>
          </div>
        </dl>
        <button type="button" data-dialog-initial class="btn btn-sm mt-6 w-full" (click)="showShortcuts = false">Close</button>
      </div>
    </div>

    <app-install-help *ngIf="showInstallHelp" (closed)="showInstallHelp = false"></app-install-help>

    <!-- Attending-doctor picker for admin-initiated consultations -->
    <div *ngIf="doctorPick?.open()" appDialog (appDialogClose)="doctorPick?.choose(null)" class="fixed inset-0 z-[100] flex items-center justify-center p-4"
         role="dialog" aria-modal="true" aria-label="Select responsible doctor">
      <div class="fixed inset-0 bg-black/50" (click)="doctorPick?.choose(null)"></div>
      <div class="relative w-full max-w-md rounded-lg bg-white p-6 shadow-lg border border-gray-200">
        <h3 class="text-lg font-bold text-gray-800">Select responsible doctor</h3>
        <p class="text-sm text-gray-500 mt-1">The consultation is recorded under their license. They remain clinically responsible.</p>
        <div class="mt-4">
          <label class="block text-sm font-medium text-gray-700 mb-1" for="attending-reason">Why is this visit attributed to them?</label>
          <textarea id="attending-reason" rows="2" placeholder="e.g. Covering night shift for Dr. Rao"
              [value]="doctorPick?.reasonInput() ?? ''"
              (input)="onAttendingReasonInput($event)"
              class="w-full border rounded-lg p-2 text-sm outline-none focus:ring-2 focus:ring-blue-500"></textarea>
          <p *ngIf="doctorPick?.reasonError()" role="alert" class="text-xs text-red-600 mt-1">A short reason is required — it is written to the audit trail.</p>
        </div>
        <div class="mt-4 space-y-2 max-h-64 overflow-y-auto">
          <button *ngFor="let d of doctorPick?.doctors() ?? []" (click)="doctorPick?.choose(d.id)"
                  class="w-full text-left px-4 py-3 rounded-lg border border-gray-200 hover:border-blue-400 hover:bg-blue-50 transition flex items-center justify-between gap-3">
            <span>
              <span class="block font-semibold text-gray-800">{{ d.name }}</span>
              <span class="block text-xs text-gray-500">{{ d.specialty || 'General' }}<span *ngIf="d.license_number"> • {{ d.license_number }}</span></span>
            </span>
            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" class="w-4 h-4 text-gray-400"><path stroke-linecap="round" stroke-linejoin="round" d="m8.25 4.5 7.5 7.5-7.5 7.5" /></svg>
          </button>
        </div>
        <div class="mt-4 flex justify-end">
          <button (click)="doctorPick?.choose(null)" class="px-4 py-2 text-gray-600 hover:bg-gray-100 rounded border bg-white transition-colors">Cancel</button>
        </div>
      </div>
    </div>

  `,
  styles: [`
    .menu a {
        @apply rounded-lg font-medium text-gray-600 hover:text-primary hover:bg-base-200 transition-all duration-200 outline-none;
    }
    .menu a.active, .menu a.router-link-active {
        @apply !bg-primary !text-white;
    }
    /* Ensure active item hover state */
    .menu a.active:hover, .menu a.router-link-active:hover {
        @apply !bg-primary !text-white brightness-110;
    }
    /* Icon handling */
    .menu a svg {
        @apply stroke-current;
    }
  `]
})
export class MainLayoutComponent implements OnInit, OnDestroy {
  readonly sealed = isSealedRecords();
  get roleName(): string {
    return this.currentUser?.is_root ? 'Root user' : roleLabel(this.currentUser?.role);
  }

  /** Sidebar badge: live count served by QueueCountService (0 pre-login). */
  get queueCount(): number {
    try {
      return this.queueCountService?.count() ?? 0;
    } catch {
      return 0;
    }
  }
  currentUser: any = null;
  private routerSub?: Subscription;

  @ViewChild('drawerCheckbox') drawerCheckbox!: ElementRef<HTMLInputElement>;

  /** The side menu is showing over the page (below 1024px). */
  menuOpen = false;
  /** A text field has focus, so a phone's keyboard is up. */
  private typing = false;

  /**
   * Not in a consultation, which has its own action bar at the bottom, and not
   * over the on-screen keyboard, where it would take the room being typed in.
   */
  get showBottomNav(): boolean {
    return !this.typing && !(this.router.url || '').startsWith('/visit/');
  }

  @HostListener('document:focusin', ['$event'])
  onFocusIn(event: Event): void {
    this.typing = isTextEntry(event.target);
  }

  @HostListener('document:focusout')
  onFocusOut(): void {
    // Read once focus has settled: the event can name no next element while a
    // field still ends up focused, and the bar must not move under a tap.
    setTimeout(() => { this.typing = isTextEntry(document.activeElement); });
  }

  /** Phone pages with their own heading; the shared header would only repeat it. */
  get ownHeading(): boolean {
    const page = (this.router.url || '').split(/[?#;]/)[0].split('/')[1];
    return isPhone() && ['dashboard', 'queue', 'patients', 'appointments', 'more'].includes(page);
  }

  onDrawerToggle(open: boolean): void {
    this.menuOpen = open;
  }

  constructor(
    public router: Router,
    public dialogService: DialogService,
    private authService: AuthService,
    private ngZone: NgZone,
    public runtime: RuntimeService,
    public tourService: TourService,
    public doctorPick?: DoctorPickService,
    private queueCountService?: QueueCountService,
    public server?: ServerConnectionService,
    private unsavedWork?: UnsavedWorkService,
    public install?: InstallService,
    public cloudOffer?: CloudOfferService
  ) {
    this.currentUser = this.authService.getUser();
  }

  showShortcuts = false;
  showInstallHelp = false;
  get canSeeBilling(): boolean {
    return BILLING_ROLES.includes(this.currentUser?.role);
  }

  readonly shortcuts: ShortcutInfo[] = shortcutList(/Mac/i.test(navigator.platform || navigator.userAgent || ''));

  @HostListener('document:keydown', ['$event'])
  onShortcut(event: KeyboardEvent): void {
    if (event.key === 'Escape' && this.menuOpen) {
      event.preventDefault?.();
      this.closeDrawer();
      return;
    }
    if (event.key === 'Escape' && this.showShortcuts) {
      // Claimed, so a dialog underneath stays open.
      event.preventDefault?.();
      this.showShortcuts = false;
      return;
    }
    const action = resolveShortcut(event);
    if (!action || !this.currentUser) return;
    // Never navigate out from under an open dialog: it may hold unsaved input.
    if (action !== 'show-help' && document.querySelector('[aria-modal="true"], [data-modal-open]')) return;
    event.preventDefault();
    this.runShortcut(action);
  }

  runShortcut(action: ShortcutAction): void {
    const go = (path: string, queryParams?: Record<string, string>) =>
      this.ngZone.run(() => void this.router.navigate([path], queryParams ? { queryParams } : undefined));
    switch (action) {
      case 'show-help': this.ngZone.run(() => { this.showShortcuts = !this.showShortcuts; }); break;
      // A fresh value each time, so pressing it again on the same page still fires.
      case 'new-patient': go('/patients', { new: String(Date.now()) }); break;
      case 'search-patients': go('/patients', { focus: String(Date.now()) }); break;
      case 'go-dashboard': go('/dashboard'); break;
      case 'go-queue': go('/queue'); break;
      case 'go-patients': go('/patients'); break;
      case 'go-visits': go('/visits'); break;
      case 'go-appointments': go('/appointments'); break;
    }
  }

  openInstallHelp(): void {
    // The menu closes when focus leaves it.
    (document.activeElement as HTMLElement | null)?.blur();
    this.closeDrawer();
    this.showInstallHelp = true;
  }

  retakeTour() {
    try {
      localStorage.removeItem('nd.tour.dismissed');
    } catch { /* ignore */ }
    this.tourService.start(this.currentUser?.role || '');
  }

  /** Reason typed in the attending-doctor picker (KB-1 audit). */
  onAttendingReasonInput(event: Event): void {
    const value = (event.target as HTMLTextAreaElement | null)?.value ?? '';
    this.doctorPick?.reasonInput.set(value);
    this.doctorPick?.reasonError.set(false);
  }

  private badgeRefreshId: any;
  private serverEvents: Subscription | null = null;

  ngOnInit() {
    if (!!(globalThis as any).electron) {
      void this.runtime.init();
    }
    void this.queueCountService?.refresh();
    void this.cloudOffer?.load();
    // Backup cadence for mutations that don't navigate (same 30s as the queue page).
    this.badgeRefreshId = setInterval(() => void this.queueCountService?.refresh(), 30000);
    // Server clients (#194): follow live changes instead of waiting for the poll.
    if (!(globalThis as any).electron && this.server) {
      this.server.startEvents();
      this.serverEvents = this.server.events.subscribe((event) => {
        if (event.topic === 'queue' || event.topic === 'resync') void this.queueCountService?.refresh();
      });
    }
    this.routerSub = this.router.events.subscribe(event => {
      if (event instanceof NavigationStart) {
        this.dialogService.close();
      }
      if (event instanceof NavigationEnd) {
        void this.queueCountService?.refresh();
      }
    });
  }

  ngOnDestroy() {
    if (this.badgeRefreshId) clearInterval(this.badgeRefreshId);
    this.routerSub?.unsubscribe();
    this.serverEvents?.unsubscribe();
  }

  isCopied = false;

  copyIp() {
    if (!this.runtime.lanAccessUrl) return;

    const textToCopy = this.runtime.lanAccessUrl;

    // 1. Try Electron IPC (Reliable)
    if ((globalThis as any).electron && (globalThis as any).electron.clipboard) {
      (globalThis as any).electron.clipboard.writeText(textToCopy).then(() => {
        this.showCopyFeedback();
      });
    }
    // 2. Fallback to Browser API (Dev/Web)
    else {
      navigator.clipboard.writeText(textToCopy).then(() => {
        this.showCopyFeedback();
      }).catch(err => {
        console.error('Copy failed:', err);
        // Fallback: alert? No, just log for now.
      });
    }
  }

  showCopyFeedback() {
    this.ngZone.run(() => {
      this.isCopied = true;
      setTimeout(() => {
        this.isCopied = false;
      }, 2000);
    });
  }

  get currentRouteName(): string {
    // First path segment, without query or fragment, as words:
    // "online-booking" reads "Online Booking".
    const segment = (this.router.url.split('/')[1] || '').split(/[?#;]/)[0];
    if (!segment) return 'Dashboard';
    return segment
      .split('-')
      .filter(Boolean)
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(' ');
  }

  closeDrawer() {
    this.menuOpen = false;
    if (this.drawerCheckbox && this.drawerCheckbox.nativeElement.checked) {
      this.drawerCheckbox.nativeElement.checked = false;
    }
  }

  async logout() {
    // Asked first: logging out ends the session the save would need.
    if (this.unsavedWork && !(await this.unsavedWork.confirmLeave())) return;
    try {
      await this.authService.logout();
    } catch (e) {
      console.error(e);
    }
  }

  getUserInitials(): string {
    if (!this.currentUser || !this.currentUser.name) return 'U';
    const names = this.currentUser.name.split(' ');
    if (names.length >= 2) {
      return (names[0][0] + names[1][0]).toUpperCase();
    }
    return names[0].substring(0, 2).toUpperCase();
  }
}
