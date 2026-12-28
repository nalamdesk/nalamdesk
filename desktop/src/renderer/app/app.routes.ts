import { Routes } from '@angular/router';
import { onlineBookingGuard } from './services/online-booking.guard';
import { LoginComponent } from './login/login.component';
import { DashboardComponent } from './dashboard/dashboard.component';

import { authGuard } from './guards/auth.guard';
import { adminGuard } from './guards/admin.guard';
import { hostedGuard } from './guards/hosted.guard';
import { billingGuard } from './guards/billing.guard';
import { unsavedWorkGuard } from './guards/unsaved-work.guard';

export const routes: Routes = [
    { path: '', redirectTo: 'login', pathMatch: 'full' },
    { path: 'login', component: LoginComponent },
    { path: 'setup', loadComponent: () => import('./setup/setup.component').then(m => m.SetupComponent) },
    { path: 'recover', loadComponent: () => import('./login/recovery/recovery.component').then(m => m.RecoveryComponent) },
    { path: 'change-password', loadComponent: () => import('./login/change-password/change-password.component').then(m => m.ChangePasswordComponent) },
    // Waiting-room board: full screen, outside the sidebar layout.
    { path: 'display', canActivate: [authGuard], loadComponent: () => import('./queue-display/queue-display.component').then(m => m.QueueDisplayComponent) },
    {
        path: '',
        canActivate: [authGuard],
        loadComponent: () => import('./layout/main-layout/main-layout.component').then(m => m.MainLayoutComponent),
        children: [
            { path: 'dashboard', component: DashboardComponent },
            { path: 'getting-started', loadComponent: () => import('./getting-started/getting-started.component').then(m => m.GettingStartedComponent), canActivate: [hostedGuard, adminGuard] },
            { path: 'more', loadComponent: () => import('./more/more.component').then(m => m.MoreComponent) },
            { path: 'patients', loadComponent: () => import('./patients/patient-list/patient-list.component').then(m => m.PatientListComponent) },
            { path: 'patients/:id', loadComponent: () => import('./patients/patient-details/patient-details.component').then(m => m.PatientDetailsComponent) },
            { path: 'visits', loadComponent: () => import('./visits/visit-list/visit-list.component').then(m => m.VisitListComponent) },
            { path: 'visit/:id', loadComponent: () => import('./visits/visit/visit.component').then(m => m.VisitComponent), canDeactivate: [unsavedWorkGuard], runGuardsAndResolvers: 'paramsOrQueryParamsChange' },
            { path: 'payments', loadComponent: () => import('./payments/payments.component').then(m => m.PaymentsComponent), canActivate: [billingGuard] },
            { path: 'online-booking', loadComponent: () => import('./online-booking/online-booking.component').then(m => m.OnlineBookingComponent), canActivate: [onlineBookingGuard] },
            { path: 'settings', loadComponent: () => import('./settings/settings.component').then(m => m.SettingsComponent), canActivate: [adminGuard] },
            { path: 'reports', loadComponent: () => import('./reports/reports.component').then(m => m.ReportsComponent), canActivate: [adminGuard] },
            { path: 'profile', loadComponent: () => import('./profile/profile.component').then(m => m.ProfileComponent) },
            { path: 'queue', loadComponent: () => import('./queue/queue.component').then(m => m.QueueComponent) },
            { path: 'queue-history', loadComponent: () => import('./queue-history/queue-history.component').then(m => m.QueueHistoryComponent) },
            { path: 'pharmacy', loadComponent: () => import('./pharmacy/pharmacy.component').then(m => m.PharmacyComponent) },
            { path: 'follow-ups', loadComponent: () => import('./follow-ups/follow-ups.component').then(m => m.FollowUpsComponent) },
            { path: 'appointments', loadComponent: () => import('./appointments/appointments.component').then(m => m.AppointmentsComponent) }
        ]
    }
];
