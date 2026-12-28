import { ChangeDetectorRef, Injector, runInInjectionContext } from '@angular/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DialogService } from '../shared/services/dialog.service';
import { ToastService } from '../shared/services/toast.service';
import { SealedDevicesComponent } from './sealed-devices.component';

const phone = { request: 'first', device: 'phone-aaaaaa' };
const desk = { request: 'second', device: 'computer-bbbbbb' };

/** A promise the test settles when it chooses, as a slow connection would. */
function held<T>() {
  let give!: (value: T) => void;
  const promise = new Promise<T>((resolve) => { give = resolve; });
  return { promise, give };
}

function component(records: Record<string, unknown>) {
  (globalThis as any).nalamdeskSealed = { settings: { waking: { state: async () => 'unsupported' }, ...records } };
  const injector = Injector.create({ providers: [
    { provide: DialogService, useValue: {} },
    { provide: ToastService, useValue: { success: vi.fn(), show: vi.fn() } },
    { provide: ChangeDetectorRef, useValue: { markForCheck: vi.fn() } },
  ] });
  return runInInjectionContext(injector, () => new SealedDevicesComponent());
}

describe('SealedDevicesComponent', () => {
  let view: SealedDevicesComponent;
  afterEach(() => { view.ngOnDestroy(); delete (globalThis as any).nalamdeskSealed; });

  it('never shows one request\'s number against another', async () => {
    const slow = held<string>();
    const number = vi.fn().mockReturnValueOnce(slow.promise).mockResolvedValue(null);
    view = component({ waiting: vi.fn().mockResolvedValue([phone, desk]), number, review: vi.fn(), devices: vi.fn() });

    await view.look(phone);
    const looking = (view as any).watch();
    await vi.waitFor(() => expect(number).toHaveBeenCalledWith('first'));
    await view.look(desk);
    slow.give('1111 1111');
    await looking;

    expect(view.checking).toEqual(desk);
    expect(view.number).toBeNull();
  });

  it('keeps the newer list when something was done while it looked for marks', async () => {
    const slow = held<any>();
    const marked = { devices: [{ device: 'phone-aaaaaa', behind: true }] };
    const newer = { devices: [] };
    const devices = vi.fn().mockReturnValueOnce(slow.promise).mockResolvedValue(newer);
    view = component({ waiting: vi.fn().mockResolvedValue([]), devices, codesSaved: vi.fn() });
    view.view = marked as any;

    const looking = (view as any).watch();
    await vi.waitFor(() => expect(devices).toHaveBeenCalled());
    await view.codesSaved();
    slow.give(marked);
    await looking;

    expect(view.view).toEqual(newer);
  });

  it('shows the devices once the sign-in is back after a reload', async () => {
    const devices = vi.fn().mockRejectedValueOnce(new Error('Sign in first')).mockResolvedValue({ devices: [] });
    view = component({ waiting: vi.fn().mockResolvedValue([]), devices });
    await (view as any).load();
    expect(view.error).toBe('Sign in first');
    await (view as any).watch();
    expect(view.view).toEqual({ devices: [] });
    expect(view.error).toBe('');
  });

  it('does not bring back a request that has been answered', async () => {
    const slow = held<typeof phone[]>();
    view = component({ waiting: vi.fn().mockReturnValue(slow.promise), refuse: vi.fn(), review: vi.fn() });

    const looking = (view as any).watch();
    await view.look(phone);
    await view.refuse();
    slow.give([phone, desk]);
    await looking;

    expect(view.waiting).toEqual([desk]);
  });

  it('offers to wake this device only where that can be done, and says why it could not', async () => {
    const waking = { state: vi.fn().mockResolvedValue('unpaired'), turnOn: vi.fn(), turnOff: vi.fn() };
    view = component({ waiting: vi.fn().mockResolvedValue([]), devices: vi.fn(), waking });
    await (view as any).lookAtWaking();
    expect(view.waking).toBeNull();
    waking.state.mockRejectedValueOnce(new Error('No connection'));
    await (view as any).lookAtWaking();
    expect(view.waking).toBeNull();
    waking.state.mockResolvedValue('off');
    await (view as any).watch();
    expect(view.waking).toBe('off');

    waking.state.mockResolvedValue('blocked');
    waking.turnOn.mockRejectedValue(new Error('Allow notifications for NalamDesk in this browser first.'));
    await view.switchWaking();
    expect(view.error).toBe('Allow notifications for NalamDesk in this browser first.');
    expect(view.waking).toBe('blocked');

    waking.state.mockResolvedValue('off');
    view.waking = 'on';
    await view.switchWaking();
    expect(waking.turnOff).toHaveBeenCalledOnce();
    expect(view.waking).toBe('off');
  });
});
