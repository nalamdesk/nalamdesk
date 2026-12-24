/** The sealed records bridge marks the page before Angular starts. */
export function isSealedRecords(): boolean {
  return !!(globalThis as { nalamdeskSealed?: unknown }).nalamdeskSealed;
}

export const SEALED_NOT_AVAILABLE = 'Not available with sealed records yet';
