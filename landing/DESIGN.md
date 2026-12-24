# Design guide for nalamdesk.com

Follow this for every change to the landing site. Stack: Astro 7 (static pages), Tailwind CSS 4, no client framework, no new packages. The site must look calm, precise and clinical: white space, one accent colour, real product screenshots.

## Colour tokens (src/styles/global.css). Never write another hex blue.
| Token | Value | Allowed use |
|---|---|---|
| `cobalt` | #1868db | Primary button fill, text links, active nav, icons, 3px card top rule. Never a section, band, header or footer background |
| `cobalt-dark` | #1254b0 | Hover state of cobalt only |
| `cobalt-soft` | #eaf2fd | Section band background, icon tile background, "in testing" pill |
| `ink` | #0f172a | Headings |
| `slate-700` / `slate2` | #334155 / #475569 | Body text / secondary text |
| `line` | #dbe2ea | 1px borders and dividers |
| white | #fff | Page, card and footer background |
No red, orange, gradients, glass effects or coloured shadows. Status is shown by words in a pill, not by loud colour.

## Type
- `font-display` (Plus Jakarta Sans) for headings, `font-body` (Inter) for the rest.
- h1: `font-display text-[clamp(36px,4.6vw,60px)] font-extrabold leading-[1.08] tracking-[-0.025em] text-balance`, max 20ch. One per page.
- h2: `font-display text-[clamp(26px,2.8vw,36px)] font-extrabold leading-[1.12] tracking-[-0.02em] text-balance`.
- Card title (h3): `font-display text-[20px] font-bold leading-tight`.
- Intro: 19px `text-slate2`, max 62ch. Body: 17px, line-height 1.6, max 60ch. Nothing below 15px.

## Space and layout
- Container: `mx-auto w-full max-w-[1200px] px-5 md:px-6`. Left aligned.
- Page top: `pt-10 md:pt-16`. Between sections: 56px on phone, 88px from 768px. Card padding 24px. Grid gap 24px.
- Breakpoint: `md` (768px) for two or three columns; one column below it. Must work at 320, 360, 390, 768 and 1440px with no sideways scroll.
- Screenshots always go through `<Shot>`; it sets the frame, the phone image, width and height.

## Components and states
- Primary button: `class="btn"`. Secondary: `class="btn btn-outline"`. Add `max-md:w-full` when it is a page's main action. At most one primary button per section. Hover and focus styles already exist: do not restyle them.
- Link on its own line: `inline-block py-1 font-semibold text-cobalt hover:text-cobalt-dark hover:underline`. No underline at rest. Links inside a sentence are styled by `.detail p a`.
- Card: `rounded-2xl border border-line bg-white p-6`. No shadow, no hover lift unless the whole card is a link (then `hover:border-cobalt`).
- Icon tile: 40x40, `rounded-xl bg-cobalt-soft text-cobalt`, with an inline 20x20 outline SVG (`fill="none" stroke="currentColor" stroke-width="1.75"`), `aria-hidden="true"`. No emoji.
- Pill: `rounded-full px-3 py-1 text-[15px] font-medium`, `bg-cobalt-soft text-cobalt-dark` or `bg-slate-100 text-slate-700`.

## Accessibility targets
Text contrast at least 4.5:1, borders of controls and icons 3:1. Tap targets at least 44px high. Headings in order (h1, h2, h3). Diagrams are real HTML text, not images, and read correctly top to bottom. Nothing relies on colour alone. No animation.

## Wording
Professional, plain and short. Do not add claims, features, numbers, jokes or slogans. No em dashes, no exclamation marks. British spelling for "licence" (noun).

## Do not
1. No large solid blue areas.
2. No red warning panels or red-heavy screenshots.
3. No rows of plain underlined blue links.
4. No casual copy ("is up to you", "See everything it does").
5. No walls of text: at most 2 sentences or 30 words in a block, and no page that is only text.
6. No second blue, and no generic AI-looking decoration.
7. Do not touch the wording of Terms, Privacy or the disclaimer.
