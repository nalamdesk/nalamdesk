/**
 * The one definition of triage colours (DESIGN.md): red, orange, blue, green.
 * Always shown with the word. Shades keep 4.5:1 text contrast.
 */
export type Urgency = 'immediate' | 'urgent' | 'priority' | 'routine';

export interface UrgencyStyle {
  label: 'Immediate' | 'Urgent' | 'Priority' | 'Routine';
  badge: string;
  /** Triage choice that is not selected. */
  choice: string;
}

export const URGENCY: Record<Urgency, UrgencyStyle> = {
  immediate: { label: 'Immediate', badge: 'border-red-700 bg-red-700 text-white motion-safe:animate-pulse', choice: 'border-red-700 bg-white text-red-700 hover:bg-red-50' },
  urgent: { label: 'Urgent', badge: 'border-orange-700 bg-orange-700 text-white', choice: 'border-orange-700 bg-white text-orange-800 hover:bg-orange-50' },
  priority: { label: 'Priority', badge: 'border-blue-700 bg-blue-700 text-white', choice: 'border-blue-700 bg-white text-blue-700 hover:bg-blue-50' },
  routine: { label: 'Routine', badge: 'border-green-700 bg-green-100 text-green-800', choice: 'border-green-700 bg-white text-green-800 hover:bg-green-50' }
};

export const URGENCY_LEVELS = Object.keys(URGENCY) as Urgency[];

export function urgencyOf(level: unknown): Urgency {
  const key = String(level || '').toLowerCase();
  return URGENCY_LEVELS.includes(key as Urgency) ? key as Urgency : 'routine';
}
