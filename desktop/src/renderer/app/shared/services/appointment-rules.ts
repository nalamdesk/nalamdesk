/**
 * One place for what a booking's status allows, so the Appointments page and
 * the dashboard list the same bookings and offer the same actions.
 */
export function canCheckIn(status: unknown): boolean {
  return String(status ?? '').toLowerCase() === 'confirmed';
}
