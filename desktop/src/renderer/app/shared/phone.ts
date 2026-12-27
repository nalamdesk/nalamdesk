import { signal } from '@angular/core';

/** The same width as Tailwind's `md:` breakpoint: below it a page draws its phone layout. */
export const PHONE_QUERY = '(max-width: 767px)';

const query = typeof window !== 'undefined' ? window.matchMedia?.(PHONE_QUERY) : undefined;

/**
 * True on a phone-width screen. Pages render one layout or the other, never
 * both, so wider screens keep exactly the markup they had.
 */
export const isPhone = signal(!!query?.matches);
const update = (event: MediaQueryListEvent) => isPhone.set(event.matches);
// Safari before 14 only has addListener.
if (query?.addEventListener) query.addEventListener('change', update);
else query?.addListener?.(update);
