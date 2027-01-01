import { ChangeDetectorRef, Component, OnDestroy, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { Router } from '@angular/router';
import { DataService } from '../../../services/api.service';
import { LiveEventsService } from '../../../services/live-events.service';
import { TranslatePipe } from '../../../i18n/t.pipe';

export interface AppNotification {
    id: number;
    kind: string;
    created_at: string;
    read_at: string | null;
    patient_id: number | null;
    patient_name: string | null;
    abha_address: string;
}

const TITLES: Record<string, string> = {
    'consent-granted': 'Patient approved your records request',
    'consent-denied': 'Patient refused your records request',
    'consent-expired': 'Consent to share records has ended',
    'consent-revoked': 'Patient withdrew consent to share records',
    'consent-failed': 'Records request could not be sent',
    'records-arrived': 'Outside records have arrived'
};

/** The signed-in person's notifications: a bell, its unread count and the list. */
@Component({
    selector: 'app-notification-bell',
    standalone: true,
    imports: [CommonModule, TranslatePipe],
    template: `
    <div class="dropdown dropdown-end" data-testid="notifications">
      <button type="button" tabindex="0" class="btn btn-ghost btn-circle h-11 min-h-11 w-11" (click)="load()"
              [attr.aria-label]="unread ? ('Notifications' | t) + ', ' + ('{count} unread' | t:{ count: unread }) : ('Notifications' | t)">
        <span class="indicator">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg>
          <span *ngIf="unread" data-testid="notification-count"
                class="indicator-item badge badge-sm border-0 bg-red-600 px-1 text-xs font-bold text-white">{{ unread > 9 ? '9+' : unread }}</span>
        </span>
      </button>
      <div tabindex="0" class="dropdown-content z-[50] mt-2 w-80 max-w-[calc(100vw-1rem)] rounded-box border border-gray-200 bg-white shadow-menu">
        <div class="flex items-center justify-between gap-2 border-b border-gray-200 px-4 py-2">
          <h2 class="font-bold text-gray-900">{{ 'Notifications' | t }}</h2>
          <button *ngIf="unread" type="button" (click)="markRead()" class="btn btn-ghost btn-sm text-blue-700">{{ 'Mark all as read' | t }}</button>
        </div>
        <p *ngIf="!items.length" class="px-4 py-6 text-center text-sm text-gray-600">{{ 'No notifications yet' | t }}</p>
        <ul class="max-h-96 overflow-y-auto">
          <li *ngFor="let item of items" class="border-b border-gray-100 last:border-0">
            <button type="button" (click)="open(item)" class="flex w-full items-start gap-2 px-4 py-3 text-left hover:bg-gray-50">
              <span class="mt-1.5 h-2 w-2 flex-none rounded-full" [class.bg-blue-600]="!item.read_at"></span>
              <span class="min-w-0 flex-1">
                <span class="block text-sm text-gray-900" [class.font-semibold]="!item.read_at">{{ title(item) | t }}</span>
                <span class="block break-words text-sm text-gray-700">{{ item.patient_name || item.abha_address }}</span>
                <span class="block text-xs text-gray-500">{{ when(item) | date:'d MMM, h:mm a' }}</span>
              </span>
            </button>
          </li>
        </ul>
      </div>
    </div>
    `
})
export class NotificationBellComponent implements OnInit, OnDestroy {
    items: AppNotification[] = [];
    unread = 0;
    private latest = 0;
    private stop: () => void = () => undefined;

    constructor(
        private readonly data: DataService,
        private readonly live: LiveEventsService,
        private readonly router: Router,
        private readonly changes: ChangeDetectorRef
    ) { }

    ngOnInit(): void {
        this.stop = this.live.watch(['notifications'], () => void this.load());
        void this.load();
    }

    ngOnDestroy(): void {
        this.stop();
    }

    async load(): Promise<void> {
        await this.show(this.data.invoke('getMyNotifications'));
    }

    async markRead(id?: number): Promise<void> {
        await this.show(this.data.invoke('markNotificationsRead', id ? { id } : {}));
    }

    async open(item: AppNotification): Promise<void> {
        (document.activeElement as HTMLElement | null)?.blur();
        if (!item.read_at) await this.markRead(item.id);
        if (item.patient_id) await this.router.navigate(['/patients', item.patient_id], { queryParams: { tab: 'external' } });
    }

    title(item: AppNotification): string {
        return TITLES[item.kind] ?? 'Notifications';
    }

    /** Stored times are UTC without a zone. */
    when(item: AppNotification): string {
        return `${item.created_at.replace(' ', 'T')}Z`;
    }

    /** A bell that cannot load stays quiet: it never gets in the way of the page. */
    private async show(request: Promise<unknown>): Promise<void> {
        // An older answer arriving late must not replace a newer one.
        const asked = ++this.latest;
        try {
            const result = await request as { items?: AppNotification[]; unread?: number } | null;
            if (asked !== this.latest) return;
            this.items = result?.items ?? [];
            this.unread = Number(result?.unread) || 0;
        } catch {
            return;
        }
        this.changes.markForCheck();
        this.changes.detectChanges();
    }
}
