import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ClinicComputerStatus } from '../../../shared/sealed/connector';
import { ClinicComputerComponent } from './clinic-computer.component';

const chosen = { device: 'connector-aaaaaa', label: 'Reception PC', removed: false };
const here = { device: 'connector-aaaaaa', state: 'running' as const, name: 'Reception PC' };

function component(status: ClinicComputerStatus, confirmed = true) {
  const computer = { status: vi.fn().mockResolvedValue(status), choose: vi.fn().mockResolvedValue(undefined), remove: vi.fn().mockResolvedValue(undefined) };
  (globalThis as any).nalamdeskSealed = { computer };
  const dialog = { open: vi.fn().mockResolvedValue(confirmed) };
  const offer = { refresh: vi.fn().mockResolvedValue(undefined) };
  return { computer, dialog, offer, view: new ClinicComputerComponent(dialog as any, offer as any) };
}

describe('ClinicComputerComponent', () => {
  afterEach(() => { delete (globalThis as any).nalamdeskSealed; });

  it('offers this computer only until it is the one in use', async () => {
    const { view } = component({ chosen, here });
    await view.ngOnInit();
    expect([view.isThis, view.inUseHere, view.warning]).toEqual([true, true, '']);

    const elsewhere = component({ chosen, here: { device: null, state: 'none', name: 'Desk' } }).view;
    await elsewhere.ngOnInit();
    expect([elsewhere.isThis, elsewhere.inUseHere]).toEqual([false, false]);
  });

  it('says when the chosen computer was removed or is not working', async () => {
    const removed = component({ chosen: { ...chosen, removed: true }, here }).view;
    await removed.ngOnInit();
    expect(removed.warning).toContain('removed');
    expect(removed.inUseHere).toBe(false);

    const failed = component({ chosen, here: { ...here, state: 'failed', problem: 'No keychain' } }).view;
    await failed.ngOnInit();
    expect(failed.warning).toBe('No keychain');
    expect(failed.inUseHere).toBe(false);
  });

  it('asks before it stops using one, and shows what went wrong', async () => {
    const declined = component({ chosen, here }, false);
    await declined.view.ngOnInit();
    await declined.view.remove();
    expect(declined.computer.remove).not.toHaveBeenCalled();

    const { view, computer, offer } = component({ chosen: null, here });
    computer.choose.mockRejectedValue(new Error('Only an administrator can do that'));
    await view.ngOnInit();
    await view.choose();
    expect(view.error).toBe('Only an administrator can do that');
    expect(view.busy).toBe(false);
    // The pairing card is asked for again, whoever answers it now.
    expect(offer.refresh).toHaveBeenCalled();
  });
});
