import { inject } from '@angular/core';
import type { NavigationError } from '@angular/router';
import { isSealedRecords } from '../services/sealed-mode';
import { ToastService } from './services/toast.service';

const TRIED = 'nd.reloaded-for';
/** A reload for the same screen this soon after one did not help. */
const AGAIN_MS = 30_000;
/** What Chrome, Firefox and Safari say when a page's file is not there. */
const FILE_MISSING = /dynamically imported module|importing a module script/i;

/**
 * An update of the hosted service replaces the files that a page left open
 * still has to fetch, one for each screen. The page then starts again with the
 * new ones, on the screen that was asked for. The sign-in lasts through a reload.
 */
export async function reloadForUpdate(event: Pick<NavigationError, 'url' | 'error'>, page: Pick<Window, 'location' | 'history' | 'sessionStorage' | 'fetch'> = window,
  toast = inject(ToastService)): Promise<void> {
  if (!isSealedRecords() || !FILE_MISSING.test(String(event.error?.message ?? event.error))) return;
  // Without the service a reload could leave nothing on the screen, and a second one would not help.
  const there = await page.fetch(page.location.pathname, { method: 'HEAD', cache: 'no-store' }).then((r) => r.ok, () => false);
  const [url, at] = JSON.parse(page.sessionStorage.getItem(TRIED) ?? '["",0]');
  if (!there || (url === event.url && Date.now() - at < AGAIN_MS)) {
    toast.error('This page could not be opened. Check your internet connection and try again.');
    return;
  }
  page.sessionStorage.setItem(TRIED, JSON.stringify([event.url, Date.now()]));
  page.history.replaceState(null, '', `#${event.url}`);
  page.location.reload();
}
