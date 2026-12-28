import type { SealedSettings } from '../../../shared/sealed/devices-screen';

/** The sealed records bridge marks the page before Angular starts. */
export function isSealedRecords(): boolean {
  return !!(globalThis as { nalamdeskSealed?: unknown }).nalamdeskSealed;
}

/** Why the records did not open on this device, or null. */
export function sealedProblem(): string | null {
  return (globalThis as { nalamdeskSealed?: { problem?(): string | null } }).nalamdeskSealed?.problem?.() ?? null;
}

export const SEALED_NOT_AVAILABLE = 'Not available for hosted organisations yet';

/** The Devices page's way to the sealed records; undefined in the ordinary app. */
export function sealedSettings(): SealedSettings | undefined {
  return (globalThis as { nalamdeskSealed?: { settings?: SealedSettings } }).nalamdeskSealed?.settings;
}
