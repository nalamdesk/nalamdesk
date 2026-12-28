/** Main's errors arrive as "Error invoking remote method ...: Error: <code>: <message>". */
export function bookingErrorText(error: unknown): string {
  const raw = String((error as { message?: unknown })?.message || error || '');
  return raw.replace(/^.*?Error: /, '').replace(/^[a-z_]+: /, '') || 'Please retry.';
}
