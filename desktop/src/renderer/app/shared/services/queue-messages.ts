import { I18nService, interpolate } from '../../i18n/i18n.service';

/** What reception reads out after someone joins the queue. */
export function queuedMessage(i18n: I18nService | undefined, name: string, token: unknown): string {
  const text = token == null ? '{name} added to the queue' : '{name} added. Token {token}';
  const params = { name, token };
  return i18n ? i18n.t(text, params) : interpolate(text, params);
}
