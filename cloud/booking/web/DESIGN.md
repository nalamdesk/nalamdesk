---
name: NalamBook
description: Public clinic booking site. White, plain, one clear action per screen, in the NalamDesk brand.
colors:
  primary: "#1868db"
  primary-deep: "#1254b0"
  primary-wash: "#eaf2fd"
  primary-content: "#ffffff"
  surface: "#ffffff"
  ground: "#f8fafc"
  band: "#f1f5f9"
  ink: "#0f172a"
  body: "#334155"
  muted: "#475569"
  line: "#dbe2ea"
  edge: "#b6c2d0"
  control: "#8a97a8"
  success: "#166534"
  success-wash: "#e9f6ee"
  wait: "#8a4b08"
  wait-wash: "#fdf3e1"
  error: "#b42318"
  error-wash: "#fdecea"
typography:
  reference-lg:
    fontFamily: "'Plus Jakarta Sans', system-ui, sans-serif"
    fontWeight: 800
    fontSize: "80px"
  display-lg:
    fontFamily: "'Plus Jakarta Sans', system-ui, sans-serif"
    fontWeight: 800
    fontSize: "52px"
  display-md:
    fontFamily: "'Plus Jakarta Sans', system-ui, sans-serif"
    fontWeight: 800
    fontSize: "38px"
  display:
    fontFamily: "'Plus Jakarta Sans', system-ui, sans-serif"
    fontWeight: 800
    fontSize: "32px"
  headline:
    fontFamily: "'Plus Jakarta Sans', system-ui, sans-serif"
    fontWeight: 800
    fontSize: "28px"
  title:
    fontFamily: "'Plus Jakarta Sans', system-ui, sans-serif"
    fontWeight: 700
    fontSize: "20px"
  lead:
    fontFamily: "'Inter', system-ui, sans-serif"
    fontWeight: 400
    fontSize: "17px"
  body:
    fontFamily: "'Inter', system-ui, sans-serif"
    fontWeight: 400
    fontSize: "16px"
  label:
    fontFamily: "'Inter', system-ui, sans-serif"
    fontWeight: 600
    fontSize: "15px"
  caption:
    fontFamily: "'Inter', system-ui, sans-serif"
    fontWeight: 500
    fontSize: "13px"
rounded:
  focus: "6px"
  control: "10px"
  notice: "12px"
  panel: "16px"
  full: "9999px"
spacing:
  sm: "8px"
  md: "16px"
  lg: "24px"
  xl: "32px"
components:
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.primary-content}"
    rounded: "{rounded.control}"
    minHeight: "48px"
  choice:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.control}"
    minHeight: "48px"
  choice-selected:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.primary-content}"
  input:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.control}"
    minHeight: "50px"
---

# Design System: NalamBook

> Scope: NalamBook, the public booking site in `cloud/booking/web`. It wears the NalamDesk mark,
> blue and type, so a patient and the clinic's staff recognise one product. The desktop console has
> its own `desktop/DESIGN.md`. Product principles live in `cloud/PRODUCT.md`.

## Overview

A patient, often on a mid-range phone and sometimes booking for a parent, finds the clinic, taps a
time and sends a request in under a minute. Screens are white with little text and one obvious next
step. Nothing is claimed that the clinic has not said.

## Pages

| Path | What it does |
| --- | --- |
| `/` | Find a clinic: search, speciality chips, rows with the next open times. |
| `/<slug>` | The clinic's own page: pick a time, then enter the patient's details. |
| `/booking/<ref>` | One visit: waiting, confirmed or declined. |
| `/visits` | Visits saved on this device, and a box to check a reference. |
| `/privacy` | How details are locked and what the server keeps. |

## Colors

- **Primary** blue: the one primary button per view, links, focus rings and the chosen time.
- **Ink** text, **body** for supporting lines, **muted** for small print. All pairs meet WCAG AA.
- **Success**, **wait** and **error** always come with words, never colour alone.
- **Edge** outlines buttons and time choices; **control** outlines fields (3:1).

## Typography

Plus Jakarta Sans for headings, Inter for everything else. Both are self-hosted so the CSP stays
`font-src 'self'`. Times, phone numbers and references use tabular figures. Use the sizes in the
ramp above and no others.

## Layout

- Phones: one column, 20px sides, a bottom bar holding the chosen time and Continue.
- From 1040px: clinic details on the left, six days of times side by side on the right.
- No sideways page scroll at 320px. Every tap target is at least 44px.

## Components

- **Choice**: a day or time. Uses `aria-pressed`; its accessible name includes the date.
- **Visit page**: the state in words, the date and time large, then calendar, directions and call.
- **Consent**: an unticked checkbox naming the clinic. Never ticked for the patient.

## Do's and Don'ts

- **Do** keep one primary button per view.
- **Do** say the clinic still has to confirm; never imply instant booking.
- **Do** keep patient details out of local storage; only the reference, clinic and time are saved.
- **Do** run `npm run lint:design` before a pull request.
- **Don't** add ratings, testimonials or prices; none of that data exists.
- **Don't** use gradients, glass effects, inline styles or anything from another origin.
