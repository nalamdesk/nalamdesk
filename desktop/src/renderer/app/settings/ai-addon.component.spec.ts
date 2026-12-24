import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AiAddonComponent } from './ai-addon.component';
import { DialogService } from '../shared/services/dialog.service';

const absent = {
  supported: true, installed: false, modelName: 'Test model', downloadBytes: 415_000_000, downloading: null, error: null
};

async function render(status: object) {
  const ai = {
    status: vi.fn().mockResolvedValue(status),
    install: vi.fn().mockResolvedValue({ ...absent, downloading: { received: 100_000_000, total: 415_000_000 } }),
    cancel: vi.fn().mockResolvedValue(absent),
    remove: vi.fn().mockResolvedValue(absent)
  };
  (window as any).electron = { ai };
  const confirm = vi.fn().mockResolvedValue(true);
  TestBed.configureTestingModule({ providers: [{ provide: DialogService, useValue: { open: confirm } }] });
  const fixture = TestBed.createComponent(AiAddonComponent);
  fixture.detectChanges();
  // The confirm dialog answers on a later turn than the click.
  const settle = async () => { await new Promise((resolve) => setTimeout(resolve)); await fixture.whenStable(); fixture.detectChanges(); };
  await settle();
  const find = (id: string) => (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>(`[data-testid="${id}"]`);
  return { fixture, find, settle, ai, confirm };
}

describe('AiAddonComponent', () => {
  afterEach(() => { delete (window as any).electron; });

  it('downloads only when asked, and shows how far it has got', async () => {
    const { fixture, find, settle, ai } = await render(absent);
    expect(find('ai-install')!.textContent).toContain('415 MB');
    expect(ai.install).not.toHaveBeenCalled();
    expect((find('ai-install') as HTMLButtonElement).disabled).toBe(true);

    find('ai-terms')!.click();
    await settle();
    find('ai-install')!.click();
    await settle();
    expect(find('ai-progress')!.textContent).toContain('100 of 415 MB');
    fixture.destroy();
  });

  it('asks before removing', async () => {
    const { find, settle, ai, confirm } = await render({ ...absent, installed: true });
    find('ai-remove')!.click();
    await settle();
    expect(confirm).toHaveBeenCalled();
    expect(ai.remove).toHaveBeenCalled();
    expect(find('ai-install')).not.toBeNull();
  });

  it('is hidden on a computer it cannot run on', async () => {
    const { find } = await render({ ...absent, supported: false });
    expect(find('settings-ai')).toBeNull();
  });
});
