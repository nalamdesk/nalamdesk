import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reloadForUpdate } from './reload-for-update';

const missing = new TypeError('Failed to fetch dynamically imported module: https://x/screens/chunk-A.js');

describe('reloadForUpdate', () => {
  let page: any;
  let kept: Map<string, string>;
  const toast = { error: vi.fn() } as any;

  beforeEach(() => {
    vi.clearAllMocks();
    (globalThis as any).nalamdeskSealed = {};
    kept = new Map();
    page = {
      location: { pathname: '/screens/', reload: vi.fn() },
      history: { replaceState: vi.fn() },
      sessionStorage: { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => kept.set(key, value) },
      fetch: vi.fn(async () => ({ ok: true }))
    };
  });
  afterEach(() => { delete (globalThis as any).nalamdeskSealed; });

  it('starts the page again on the screen that was asked for, in each browser', async () => {
    for (const error of [missing, new TypeError('error loading dynamically imported module: x'), new TypeError('Importing a module script failed.')]) {
      kept.clear();
      await reloadForUpdate({ url: '/queue', error }, page, toast);
      expect(page.history.replaceState).toHaveBeenLastCalledWith(null, '', '#/queue');
    }
    expect(page.location.reload).toHaveBeenCalledTimes(3);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('does not reload over and over, or without the service', async () => {
    await reloadForUpdate({ url: '/queue', error: missing }, page, toast);
    await reloadForUpdate({ url: '/queue', error: missing }, page, toast);
    expect(page.location.reload).toHaveBeenCalledTimes(1);
    page.fetch.mockRejectedValueOnce(new TypeError('offline'));
    await reloadForUpdate({ url: '/patients', error: missing }, page, toast);
    expect(page.location.reload).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledTimes(2);
  });

  it('still reloads when what it kept cannot be read', async () => {
    kept.set('nd.reloaded-for', '["/queue"');
    await reloadForUpdate({ url: '/queue', error: missing }, page, toast);
    expect(page.location.reload).toHaveBeenCalledTimes(1);
  });

  it('leaves other errors, and the app that is not hosted, alone', async () => {
    await reloadForUpdate({ url: '/queue', error: new Error('a fault in the page') }, page, toast);
    delete (globalThis as any).nalamdeskSealed;
    await reloadForUpdate({ url: '/queue', error: missing }, page, toast);
    expect(page.fetch).not.toHaveBeenCalled();
    expect(page.location.reload).not.toHaveBeenCalled();
  });
});
