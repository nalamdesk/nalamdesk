/** Whole minutes since a SQL or ISO timestamp (UTC), or null when it cannot be read. */
export function minutesSince(value: string | null | undefined): number | null {
  if (!value) return null;
  const normalized = value.replace(' ', 'T');
  const start = new Date(normalized.endsWith('Z') ? normalized : normalized + 'Z').getTime();
  if (Number.isNaN(start)) return null;
  // A clock a little ahead reads as just arrived.
  return Math.max(0, Math.floor((Date.now() - start) / 60000));
}
