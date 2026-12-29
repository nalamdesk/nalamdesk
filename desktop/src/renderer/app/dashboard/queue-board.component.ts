import { Component, NgZone, OnDestroy, OnInit, Optional } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterLink } from '@angular/router';

import { DataService } from '../services/api.service';
import { LiveEventsService } from '../services/live-events.service';
import { LoadingRowsComponent, LoadingValueComponent } from '../shared/components/loading/loading.component';

export interface BoardEntry {
  id: number;
  tokenNo: number | null;
  tokenDate: string | null;
  status: 'waiting' | 'in-consult' | 'completed' | string;
  urgency: string;
  patientName: string;
  appointmentId: number | null;
  appointmentTime: string | null;
  checkInTime: string | null;
  startedAt: string | null;
  completedAt: string | null;
  doctorName: string | null;
}

export interface QueueBoard {
  date: string;
  current: BoardEntry[];
  waiting: BoardEntry[];
  completed: BoardEntry[];
  issued: number;
}

/** SQLite CURRENT_TIMESTAMP text ("YYYY-MM-DD HH:MM:SS", UTC) as a Date. */
export function sqliteUtc(value: string | null | undefined): Date | null {
  if (!value) return null;
  const text = String(value).trim();
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(text) ? `${text.replace(' ', 'T')}Z` : text;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Token blocks in number order: done, running and waiting together. */
export function boardBlocks(board: QueueBoard | null): BoardEntry[] {
  if (!board) return [];
  return [...board.completed, ...board.current, ...board.waiting]
    .filter((e) => e.tokenNo != null)
    .sort((a, b) => String(a.tokenDate ?? '').localeCompare(String(b.tokenDate ?? '')) || (a.tokenNo! - b.tokenNo!));
}

/**
 * Home-page live queue: the token with the doctor now, who is next, and
 * every token issued today as a block. Refreshes itself when the queue
 * changes on any computer (a finished consultation moves it to the next
 * token), with a slow poll as the fallback.
 */
@Component({
  selector: 'app-queue-board',
  standalone: true,
  imports: [CommonModule, RouterLink, LoadingRowsComponent, LoadingValueComponent],
  template: `
    <section *ngIf="available" data-testid="queue-board" aria-label="Today's queue"
             class="mb-8 grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.8fr)] gap-6">

      <!-- Now consulting -->
      <div class="relative overflow-hidden rounded-2xl bg-blue-600 text-white p-6 shadow-lg shadow-blue-600/20" aria-live="polite">
        <div class="absolute -right-10 -top-10 h-40 w-40 rounded-full bg-white/10"></div>
        <div class="relative flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-white/90">
          <span class="relative flex h-2.5 w-2.5" *ngIf="now">
            <span class="absolute inline-flex h-full w-full animate-ping rounded-full bg-white opacity-60"></span>
            <span class="relative inline-flex h-2.5 w-2.5 rounded-full bg-white"></span>
          </span>
          Now consulting
        </div>

        <ng-container *ngIf="now; else idle">
          <div class="relative mt-3 font-display text-7xl md:text-8xl font-bold leading-none tracking-tight" data-testid="board-current-token">#{{ now.tokenNo ?? '-' }}</div>
          <div class="relative mt-3 text-lg font-semibold truncate" data-testid="board-current-name">{{ now.patientName }}</div>
          <div class="relative text-sm text-white/95">
            <span *ngIf="now.doctorName">with {{ now.doctorName }}</span>
            <span *ngIf="now.doctorName && now.startedAt"> · </span>
            <span *ngIf="now.startedAt">since {{ sqliteUtc(now.startedAt) | date:'shortTime' }}</span>
          </div>
          <div *ngIf="board!.current.length > 1" class="relative mt-4 flex flex-wrap gap-2">
            <span *ngFor="let other of board!.current.slice(1)" class="rounded-full bg-white/15 px-3 py-1 text-sm font-semibold">
              #{{ other.tokenNo ?? '-' }}<span *ngIf="other.doctorName" class="font-normal text-white/95"> · {{ other.doctorName }}</span>
            </span>
          </div>
        </ng-container>
        <ng-template #idle>
          <div class="relative mt-3 font-display text-6xl font-bold leading-none text-white/60" data-testid="board-current-token">--</div>
          <div *ngIf="loaded" class="relative mt-3 text-base text-white/90">No consultation running</div>
          <app-loading-value *ngIf="!loaded"></app-loading-value>
        </ng-template>

        <div class="relative mt-6 flex items-end justify-between gap-4 border-t border-white/20 pt-4">
          <div class="min-w-0">
            <div class="text-xs font-semibold uppercase tracking-wider text-white/95">Up next</div>
            <div class="font-display text-3xl font-bold" data-testid="board-next-token"><ng-container *ngIf="loaded">{{ next ? '#' + (next.tokenNo ?? '-') : 'None waiting' }}</ng-container><app-loading-value *ngIf="!loaded"></app-loading-value></div>
            <div *ngIf="next" class="text-sm text-white/95 truncate">{{ next.patientName }}</div>
          </div>
          <div class="text-right shrink-0">
            <div class="text-xs font-semibold uppercase tracking-wider text-white/95">Waiting</div>
            <div class="font-display text-3xl font-bold" data-testid="board-waiting-count"><ng-container *ngIf="loaded">{{ board?.waiting?.length || 0 }}</ng-container><app-loading-value *ngIf="!loaded"></app-loading-value></div>
          </div>
        </div>
      </div>

      <!-- Today's tokens -->
      <div class="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm">
        <div class="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 class="font-display text-lg font-bold text-gray-800">Today's tokens</h2>
            <p class="text-sm text-gray-500" data-testid="board-summary">
              <ng-container *ngIf="loaded">{{ board?.issued || 0 }} issued · {{ board?.completed?.length || 0 }} done · {{ board?.waiting?.length || 0 }} waiting</ng-container>
              <app-loading-value *ngIf="!loaded"></app-loading-value>
            </p>
          </div>
          <a routerLink="/queue-history" class="btn btn-sm btn-ghost border border-gray-200 gap-1" data-testid="board-history-link">
            <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l4 2"/></svg>
            History
          </a>
        </div>

        <div *ngIf="loaded && blocks.length === 0" class="mt-6 rounded-xl border border-dashed border-gray-200 py-8 text-center text-sm text-gray-500">
          No tokens yet today. The first patient checked in gets token #1.
        </div>
        <app-loading-rows *ngIf="!loaded" class="mt-6"></app-loading-rows>

        <ol *ngIf="blocks.length > 0" class="mt-5 flex flex-wrap gap-2.5" data-testid="board-blocks">
          <li *ngFor="let block of blocks; trackBy: trackById"
              class="relative flex h-14 w-14 items-center justify-center rounded-xl font-display text-lg font-bold transition-colors"
              [ngClass]="blockClass(block)"
              [attr.data-status]="block.status"
              [attr.title]="blockTitle(block)"
              [attr.aria-label]="blockTitle(block)">
            {{ block.tokenNo }}
            <svg *ngIf="block.status === 'completed'" class="absolute right-1 top-1 h-3 w-3 text-emerald-700" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path fill-rule="evenodd" d="M16.7 5.3a1 1 0 0 1 0 1.4l-8 8a1 1 0 0 1-1.4 0l-4-4a1 1 0 1 1 1.4-1.4L8 12.6l7.3-7.3a1 1 0 0 1 1.4 0Z" clip-rule="evenodd"/></svg>
            <span *ngIf="block.status === 'waiting' && isUrgent(block)" class="absolute right-1 top-1 h-2 w-2 rounded-full bg-red-500" aria-hidden="true"></span>
          </li>
        </ol>

        <div *ngIf="blocks.length > 0" class="mt-5 flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-gray-500">
          <span class="flex items-center gap-1.5"><span class="h-3 w-3 rounded bg-blue-600"></span>With doctor</span>
          <span class="flex items-center gap-1.5"><span class="h-3 w-3 rounded border-2 border-blue-400 bg-white"></span>Next</span>
          <span class="flex items-center gap-1.5"><span class="h-3 w-3 rounded border-2 border-gray-200 bg-white"></span>Waiting</span>
          <span class="flex items-center gap-1.5"><span class="h-3 w-3 rounded border border-emerald-200 bg-emerald-50"></span>Done</span>
          <span class="flex items-center gap-1.5"><span class="h-2 w-2 rounded-full bg-red-500"></span>Urgent</span>
        </div>
      </div>
    </section>
  `
})
export class QueueBoardComponent implements OnInit, OnDestroy {
  board: QueueBoard | null = null;
  blocks: BoardEntry[] = [];
  loaded = false;
  /** False when this role cannot read the board; the section then stays hidden. */
  available = true;
  readonly sqliteUtc = sqliteUtc;

  private pollId: ReturnType<typeof setInterval> | null = null;
  private debounceId: ReturnType<typeof setTimeout> | null = null;
  private stopEvents: (() => void) | null = null;

  constructor(
    private readonly data: DataService,
    private readonly zone: NgZone,
    @Optional() private readonly live?: LiveEventsService
  ) { }

  get now(): BoardEntry | null {
    return this.board?.current?.[0] ?? null;
  }

  get next(): BoardEntry | null {
    return this.board?.waiting?.[0] ?? null;
  }

  ngOnInit(): void {
    void this.load();
    // A finished consultation anywhere moves the board on at once.
    this.stopEvents = this.live?.watch(['queue', 'appointments'], () => this.scheduleLoad()) ?? null;
    // Fallback for missed events, and to roll over to a new day.
    this.pollId = setInterval(() => void this.load(), 30_000);
  }

  ngOnDestroy(): void {
    if (this.pollId) clearInterval(this.pollId);
    if (this.debounceId) clearTimeout(this.debounceId);
    this.stopEvents?.();
  }

  /** One refetch for a burst of events (a completion raises several topics). */
  scheduleLoad(): void {
    if (this.debounceId) clearTimeout(this.debounceId);
    this.debounceId = setTimeout(() => {
      this.debounceId = null;
      void this.load();
    }, 150);
  }

  async load(): Promise<void> {
    try {
      const board = await this.data.invoke<QueueBoard>('getQueueBoard');
      this.zone.run(() => {
        this.board = board;
        this.blocks = boardBlocks(board);
        this.available = true;
        this.loaded = true;
      });
    } catch (e: any) {
      this.zone.run(() => {
        this.loaded = true;
        if (/forbidden|unauthori/i.test(String(e?.message || ''))) this.available = false;
      });
      console.error('[QueueBoard] Board unavailable', e);
    }
  }

  isUrgent(entry: BoardEntry): boolean {
    return entry.urgency === 'immediate' || entry.urgency === 'urgent';
  }

  blockClass(entry: BoardEntry): string {
    if (entry.status === 'in-consult') return 'bg-blue-600 text-white ring-4 ring-blue-200 shadow-md shadow-blue-600/30';
    if (entry.status === 'completed') return 'border border-emerald-200 bg-emerald-50 text-emerald-700';
    if (this.next && entry.id === this.next.id) return 'border-2 border-blue-400 bg-white text-blue-700';
    return 'border-2 border-gray-200 bg-white text-gray-700';
  }

  blockTitle(entry: BoardEntry): string {
    const state = entry.status === 'in-consult' ? 'with the doctor'
      : entry.status === 'completed' ? 'done'
        : (this.next && entry.id === this.next.id) ? 'next' : 'waiting';
    const carried = this.board && entry.tokenDate && entry.tokenDate !== this.board.date ? ` (from ${entry.tokenDate})` : '';
    return `Token ${entry.tokenNo}${carried}: ${entry.patientName}, ${state}`;
  }

  trackById(_: number, entry: BoardEntry): number {
    return entry.id;
  }
}
