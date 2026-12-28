# Privacy Policy — NalamDesk

**Last updated:** 2026-12-25

## Summary

NalamDesk is an offline-first medical practice management system. Your
clinical data lives on your clinic's own computer, encrypted at rest,
and is never sent to any server by default. There is no telemetry,
analytics, or usage tracking of any kind.

## What data NalamDesk handles

- **Patient records, encounters, prescriptions, vitals, billing, and
  queue state** — stored in a local SQLite database on the clinic device.
- **User accounts** — doctor/receptionist/nurse/admin accounts with
  role-based access, stored locally.
- **Backups** — created locally on a schedule the clinic controls.

## Where data lives

- All clinical data resides in a single SQLite database file on the
  clinic computer (dev: `desktop/nalamdesk.db`; production:
  `%APPDATA%/NalamDesk` on Windows).
- The database is encrypted at rest with SQLCipher; the encryption key
  is stored in the operating system's secure keyring (Windows
  Credential Manager / DPAPI, macOS Keychain, Linux libsecret).
- No patient data is transmitted to any cloud service unless the clinic
  explicitly configures the optional cloud sync module.

## Phones and browsers

A browser connected to a NalamDesk Server, including one added to a phone's
home screen, stores no patient records for offline use. The server tells the
browser not to cache any record it sends. The browser keeps the app's own
files and a few settings, such as the language. A file that a person chooses
to download, such as a prescription PDF, is then outside the app's control.

When someone installs the app on Android, Chrome normally asks a Google
service to build it. That service receives the app's name, address and icons,
but no patient records.

## What we do NOT collect

- No telemetry, analytics, crash reporting, or usage statistics.
- No account creation with NalamDesk servers — the app runs fully
  offline.
- No advertising identifiers or tracking cookies (the landing site is a
  static Astro page with no analytics scripts).

## Optional cloud sync

- Cloud sync is opt-in and requires explicit pairing between the
  desktop app and a self-hosted or NalamDesk-managed cloud instance.
- When enabled, only appointment slots, directory entries, and transient
  booking requests are exchanged. Encounters, prescriptions, vitals,
  history, and patient clinical records never leave the device.
- The cloud holds directory, slots, and request messages — never the
  record.

## Optional private cloud backup

- Off until a clinic administrator turns it on.
- The clinic's computer uploads its encrypted backup file to NalamDesk's
  storage in India. Only the clinic's recovery code opens it, and NalamDesk
  never receives that code.
- NalamDesk holds the clinic name and phone number given at sign-up, the
  upload times and sizes, and the unencrypted header of each file (app version,
  a random vault ID and the database key locked under the recovery code).
- The newest copy is kept and older copies for 30 days. Write to
  `hello@nalamdesk.com` to have a clinic's copies deleted.

## Asking for a hosted clinic

- The sign-up page collects the clinic's name, city, the contact's name, email
  and phone number, and any note you add. NalamDesk uses them to check the
  request and to reach you, and receives them by email.
- A request that is not answered is deleted after 7 days, and a refused one
  after 30. An approved one is kept while the clinic is set up and for 30 days
  after its sign-in details are removed from your page.
- The page is served through Amazon CloudFront. It may ask Cloudflare Turnstile
  to check that a person is sending the form: your browser then talks to
  Cloudflare, which sees your internet address and details of your browser, under
  its [Turnstile privacy terms](https://www.cloudflare.com/turnstile-privacy-policy/).
  What you type in the form is not sent to it.

## Optional AI add-on

- Nothing of it is in the installer. An administrator of the desktop app may
  download it: a model from huggingface.co and the program that runs it from
  github.com. Those sites see the computer's internet address, as with any
  download. No clinic or patient data is sent.
- Once downloaded it works on that computer alone: the notes it shortens do
  not leave the computer, and its output is not saved to the record.
- Removing it in Settings deletes the downloaded files.

## WhatsApp messages

Staff can press the **WhatsApp** button to open a confirmation or reminder for a
patient. It carries the clinic's name and the appointment date and time. Nothing
is sent until the person presses send in their own WhatsApp. Opening it gives
WhatsApp (Meta) the patient's number and the drafted text. NalamDesk receives
and stores neither.

## Online booking

When a patient asks a clinic for an appointment, the details typed into the
form are locked on the patient's device so that only the clinic can read them.
NalamDesk forwards the locked copy and deletes it after 48 hours if the clinic
has not collected it. The clinic is responsible for the details once it has
them.

So the patient can check the answer, NalamDesk also keeps the request's
reference, the clinic, the time asked for or confirmed, and whether it is
confirmed, without the patient's name. A request the clinic has not confirmed is
removed after 48 hours, and a confirmed one the day after the visit. The
patient's browser saves the clinic and time of each visit, which the patient can
remove.

## Data retention and deletion

- Data persists on the clinic device until the clinic deletes it.
- Uninstalling the app does not delete the database; the clinic retains
  full control and can back up or remove the data directory manually.
- There is no password reset path by design — losing the admin password
  and recovery code means the encrypted vault cannot be recovered.

## Security

- Full-database encryption at rest with the key in the system keyring.
- Role-based access control on the desktop.
- Secret scanning and push protection are enabled on the source
  repository; CI never prints secrets.
- Vulnerability reporting: see `SECURITY.md`.

## Contact

Privacy questions, requests to see, correct or delete data we hold, and
complaints: `hello@nalamdesk.com`. Patients should ask their clinic about their
medical records. The [Terms of Use and Disclaimer](https://nalamdesk.com/terms/)
also apply.

## Changes

This policy may be updated as the product evolves. The current version
is committed in the repository at `docs/PRIVACY.md`.
