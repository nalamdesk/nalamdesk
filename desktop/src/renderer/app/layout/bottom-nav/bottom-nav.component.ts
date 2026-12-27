import { Component, ElementRef, EventEmitter, Input, Output, ViewChild } from '@angular/core';
import { CommonModule } from '@angular/common';
import { Router, RouterModule } from '@angular/router';
import { TranslatePipe } from '../../i18n/t.pipe';

export interface BottomNavItem {
  path: string;
  label: string;
  /** 24px outline icon, as SVG path data. */
  icon: string;
}

export const BOTTOM_NAV_ITEMS: readonly BottomNavItem[] = [
  { path: '/dashboard', label: 'Home', icon: 'M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z' },
  { path: '/queue', label: 'Queue', icon: 'M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01' },
  { path: '/patients', label: 'Patients', icon: 'M5 8a4 4 0 1 0 8 0a4 4 0 1 0-8 0M2 21v-1a6 6 0 0 1 6-6h2a6 6 0 0 1 6 6v1M16 4.2a4 4 0 0 1 0 7.6M22 21v-1a6 6 0 0 0-4-5.6' },
  { path: '/appointments', label: 'Appointments', icon: 'M5 4.5h14a2 2 0 0 1 2 2V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6.5a2 2 0 0 1 2-2zM3 10h18M8 2.5v4M16 2.5v4' },
];

/**
 * The phone's bottom navigation, below 768px: the main pages one tap away and
 * More for the full menu. It takes its own space under the page, so it never
 * covers anything.
 */
@Component({
  selector: 'app-bottom-nav',
  standalone: true,
  imports: [CommonModule, RouterModule, TranslatePipe],
  host: { class: 'block flex-none md:hidden print:hidden' },
  template: `
    <nav [attr.aria-label]="'Main' | t" class="flex border-t border-gray-200 bg-white pb-[env(safe-area-inset-bottom)]">
      <a *ngFor="let item of items" [routerLink]="item.path" [attr.data-testid]="'tab-' + item.path.slice(1)"
         [attr.aria-current]="isActive(item.path) ? 'page' : null"
         class="relative flex min-h-16 min-w-0 flex-auto flex-col items-center justify-center gap-1 px-0.5"
         [ngClass]="isActive(item.path) ? 'text-blue-600 font-semibold' : 'text-slate-600 font-medium'">
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" [attr.stroke-width]="isActive(item.path) ? 2.2 : 1.7"
             stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path [attr.d]="item.icon" /></svg>
        <span class="max-w-full truncate text-[11px] leading-4">{{ item.label | t }}</span>
        <ng-container *ngIf="item.path === '/queue' && queueCount > 0">
          <span aria-hidden="true" data-testid="tab-queue-count"
                class="absolute left-1/2 top-1.5 ml-1.5 min-w-[18px] rounded-full bg-slate-900 px-1 text-center text-[11px] font-semibold leading-[18px] text-white">{{ queueCount }}</span>
          <span class="sr-only">{{ '{count} in queue' | t:{ count: queueCount } }}</span>
        </ng-container>
      </a>
      <button #more type="button" data-testid="tab-more" (click)="menu.emit()"
              aria-haspopup="true" [attr.aria-expanded]="menuOpen"
              class="flex min-h-16 min-w-0 flex-auto flex-col items-center justify-center gap-1 px-0.5"
              [ngClass]="moreActive() ? 'text-blue-600 font-semibold' : 'text-slate-600 font-medium'">
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" [attr.stroke-width]="moreActive() ? 2.2 : 1.7"
             stroke-linecap="round" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16" /></svg>
        <span class="max-w-full truncate text-[11px] leading-4">{{ 'More' | t }}</span>
      </button>
    </nav>
  `,
})
export class BottomNavComponent {
  @Input() queueCount = 0;
  /** The full menu is showing. */
  @Input() menuOpen = false;
  @Output() readonly menu = new EventEmitter<void>();
  @ViewChild('more') private moreButton?: ElementRef<HTMLButtonElement>;

  readonly items = BOTTOM_NAV_ITEMS;

  constructor(private router: Router) { }

  /** A page and the pages under it: a patient's chart belongs to Patients. */
  isActive(path: string): boolean {
    const current = this.router.url.split(/[?#;]/)[0];
    return current === path || current.startsWith(path + '/');
  }

  /** Every other page is reached through More. */
  moreActive(): boolean {
    return !this.items.some((item) => this.isActive(item.path));
  }

  focusMore(): void {
    this.moreButton?.nativeElement.focus();
  }
}
