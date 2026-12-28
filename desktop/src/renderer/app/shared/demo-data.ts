import type { DataService } from '../services/api.service';
import type { DialogService } from './services/dialog.service';
import type { ToastService } from './services/toast.service';

const WORDS = {
  load: {
    method: 'seedDemoData',
    confirmTitle: 'Load demo clinic data?',
    confirmMessage: 'Adds 160 made-up patients with visits, bills, lab results, appointments and pharmacy stock, so you can explore every page. This data was generated with AI and is not about any real person or clinic. Only available while the clinic is empty, and removable in one click.',
    confirmText: 'Load demo data',
    cancelText: 'Cancel',
    successMessage: 'Demo clinic loaded.',
    successTitle: 'Welcome',
    failureTitle: 'Load failed',
    failureMessage: 'Could not load demo data.'
  },
  remove: {
    method: 'clearDemoData',
    confirmTitle: 'Remove demo data?',
    confirmMessage: 'Deletes the demo patients, everything recorded for them (including anything you added to their charts), and the demo stock. Patients you added yourself stay.',
    confirmText: 'Remove',
    cancelText: 'Keep',
    successMessage: 'Demo data removed.',
    successTitle: 'Done',
    failureTitle: 'Remove failed',
    failureMessage: 'Could not remove demo data.'
  }
} as const;

export type DemoChange = keyof typeof WORDS;

export async function confirmDemoChange(change: DemoChange, dialog?: DialogService): Promise<boolean> {
  const { confirmTitle: title, confirmMessage: message, confirmText, cancelText } = WORDS[change];
  return !!await dialog?.open({ title, message, type: 'confirm', confirmText, cancelText });
}

/** Loads or removes the demo data, then reads the page again, and says how it went. */
export async function changeDemoData(change: DemoChange, reload: () => Promise<unknown>,
  { data, dialog, toast }: { data: DataService; dialog?: DialogService; toast?: ToastService }): Promise<void> {
  const words = WORDS[change];
  try {
    await data.invoke(words.method);
    toast?.success(words.successMessage, words.successTitle);
    await reload();
  } catch (e) {
    await dialog?.open({ title: words.failureTitle, message: e instanceof Error ? e.message : words.failureMessage, type: 'error' });
  }
}
