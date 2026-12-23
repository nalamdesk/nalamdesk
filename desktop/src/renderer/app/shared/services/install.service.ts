import { Injectable, NgZone, OnDestroy, signal } from '@angular/core';
import { clientBridge } from '../../services/server-transport';

/** Chrome's deferred install prompt; not in the DOM typings. */
export interface InstallPromptEvent extends Event {
  prompt(): Promise<unknown>;
  readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

export type InstallPlatform = 'ios' | 'android' | 'other';

const PHONE_QUERY = '(max-width: 767px)';

/**
 * Adding NalamDesk to a phone's home screen. Offered only in a phone browser:
 * never in the desktop app (single-PC or joined) and never once installed.
 * Nothing is stored, and no service worker is involved.
 */
@Injectable({ providedIn: 'root' })
export class InstallService implements OnDestroy {
  readonly prompt = signal<InstallPromptEvent | null>(null);
  private readonly narrow = signal(false);
  private readonly installed = signal(false);
  private readonly inApp = !!(window as any).electron || !!clientBridge() || /Electron/i.test(navigator.userAgent);
  private readonly phoneQuery = window.matchMedia?.(PHONE_QUERY);

  private readonly onWidth = () => this.zone.run(() => this.narrow.set(!!this.phoneQuery?.matches));
  private readonly onPrompt = (event: Event) => {
    // On a desktop the browser keeps its own install control.
    if (!this.offered()) return;
    event.preventDefault();
    this.zone.run(() => this.prompt.set(event as InstallPromptEvent));
  };
  private readonly onInstalled = () => this.zone.run(() => {
    this.prompt.set(null);
    this.installed.set(true);
  });

  constructor(private readonly zone: NgZone) {
    this.narrow.set(!!this.phoneQuery?.matches);
    this.installed.set(
      !!window.matchMedia?.('(display-mode: standalone)').matches || (navigator as any).standalone === true
    );
    this.phoneQuery?.addEventListener?.('change', this.onWidth);
    window.addEventListener('beforeinstallprompt', this.onPrompt);
    window.addEventListener('appinstalled', this.onInstalled);
  }

  ngOnDestroy(): void {
    this.phoneQuery?.removeEventListener?.('change', this.onWidth);
    window.removeEventListener('beforeinstallprompt', this.onPrompt);
    window.removeEventListener('appinstalled', this.onInstalled);
  }

  offered(): boolean {
    return !this.inApp && this.narrow() && !this.installed();
  }

  platform(): InstallPlatform {
    const agent = navigator.userAgent;
    if (/iPhone|iPad|iPod/i.test(agent)) return 'ios';
    return /Android/i.test(agent) ? 'android' : 'other';
  }

  /** Shows Chrome's prompt. Only ever called from the person's own tap. */
  async install(): Promise<void> {
    const event = this.prompt();
    if (!event) return;
    // A prompt can be used once.
    this.prompt.set(null);
    await event.prompt();
    await event.userChoice;
  }
}
