# Developer Guide (Desktop)

## Setup
1.  **Prerequisites**: Node.js (v18+), python (for build tools), Visual Studio Build Tools (for native modules like `better-sqlite3`).
2.  **Install Dependencies**:
    ```bash
    cd desktop
    npm install
    ```

## Running Locally
```bash
npm start
```
This will:
1.  Start the Angular Dev Server (`ng serve`).
2.  Wait for port 4200.
3.  Launch Electron (`src/main/main.ts`).
4.  Launch the embedded Local Server (`src/server/app.ts`).

## Database
- **Development**: The database is located at `desktop/nalamdesk.db`.
- **Production**: `%APPDATA%\NalamDesk\nalamdesk.db`.
- **Tools**: Use `SQLite Viewer` extension or `DBeaver` to inspect `nalamdesk.db`.

## Authentication session boundary
- Renderer login calls `auth:login`, which sets `SessionService` in the main process.
- Renderer logout must call `auth:logout`, which runs `SessionService.clearSession()`. If that IPC fails, the renderer must not clear local storage or navigate.
- Protected IPC is gated on that main-process principal. After logout those handlers fail with `Unauthorized` until a new login.
- Logout does **not** invent a second `closeDb` / restore-fence path. The device vault stays on the existing unlock contract; only the user principal is cleared.
- Reloading the window after logout must not restore the prior role: the principal is in-memory only, and the renderer lands on `/#/login`.

## Linux vault encryption
- At process start, main calls `preferLinuxGnomeLibsecret(app.commandLine)` so Electron OSCrypt uses `gnome-libsecret` without a user-facing CLI flag.
- `ElectronSafeStorageDeviceKeyStore` still rejects `basic_text` (`INSECURE_LINUX_BACKEND`).
- If encryption is still unavailable, setup/login surfaces `ENCRYPTION_UNAVAILABLE` naming gnome-libsecret / `libsecret-1-0` / gnome-keyring. There is no second crypto stack.

## Headless key providers (#192)

NalamDesk Server ([ADR 0001](../docs/architecture/0001-headless-server.md)) has no desktop keychain, so `HeadlessKeyStores.ts` adds two more `DeviceKeyStore` providers. `SecurityService` uses them unchanged:

- `KeyFileStore` (`key-file`): a random 32-byte key in a file. `KeyFileStore.create` writes it with mode 0600 and never overwrites an existing file. On POSIX the store refuses a key file that group or other users can read.
- `PassphraseKeyStore` (`passphrase`): scrypt (N=2^17, r=8) with a fresh salt for each protected value. The cost and salt are bound into the AES-GCM AAD. Passphrases are NFKC-normalised, at least 12 characters, and `clear()` wipes them from memory.

`ExternalKeyStores.ts` adds providers whose key-encryption key (KEK) comes from outside NalamDesk. Each fetches a 32-byte KEK once, caches it in memory (`clear()` wipes it), and never writes it to disk in the clear:

- `SystemdCredsStore` (`systemd-creds`, or `tpm` with `tpm: true`): reads the KEK that systemd decrypted into `$CREDENTIALS_DIRECTORY` from `LoadCredentialEncrypted=`. `create()` runs `systemd-creds encrypt --with-key=auto` (or `tpm2`), decrypts again to prove the round trip, and writes the credential (default `/etc/credstore.encrypted/nalamdesk-vault-key`).
- `DpapiStore` (`dpapi`): a KEK wrapped by Windows DPAPI for the service account (CurrentUser scope, fixed entropy) in a blob file. It calls `ProtectedData` through PowerShell, so there is no native module.
- `KeyCommandStore` (`kms`): runs an admin-supplied command without a shell and reads the KEK from its stdout as 32 raw bytes, 64 hex characters or base64. Point it at a KMS decrypt of a wrapped data key, for example `aws kms decrypt --ciphertext-blob fileb:///etc/nalamdesk/kek.enc --query Plaintext --output text`, `gcloud kms decrypt ... --plaintext-file -`, or `vault write -field=plaintext transit/decrypt/nalamdesk ciphertext=...`.

Every provider seals values with AES-256-GCM behind its own magic prefix, so no provider opens another's payloads.

### Key slots

`security.json` can hold several unlock methods for the same DEK. `device` stays the primary slot, and extra slots live in an optional `slots` array, so the config is still version 3 and older app versions read it unchanged.

- `initializeDevice` tries the primary slot, then each extra slot, with the service's key store. A slot that decrypts but names another vault stops the search with `VAULT_BINDING_MISMATCH`.
- `addKeySlot(store, label?)` needs an open vault. It wraps the DEK with the new store and proves the result opens before saving it.
- `removeKeySlot(id)` refuses the recovery code and the last unlock method. Removing `primary` promotes the oldest extra slot.
- `listKeySlots()` never returns payloads.
- `rotateDeviceEnvelope` re-wraps the slot the process unlocked with.
- Portable backup metadata still carries only the recovery envelope, so slots never travel in backups.

## NalamDesk Server CLI (#192)

`src/server/headless/` is the headless server entry point ([ADR 0001](../docs/architecture/0001-headless-server.md)). Build it with `npm run build:server`, then run `node dist/server/server/headless/main.js <command>`. `npm run start:server` builds and starts it with the development `.env` files.

| Command | What it does |
|---|---|
| `init [--clinic-name X]` | Creates the vault (`ProvisioningService`) and the admin account, and prints the recovery code once |
| `start` (default) | Unlocks the vault, migrates, and serves `ApiServer` with `buildNetworkOptions` until SIGINT or SIGTERM: HTTPS (a self-signed certificate in the data directory unless `NALAMDESK_TLS_CERT` and `NALAMDESK_TLS_KEY` are set, or plain HTTP behind a proxy with `NALAMDESK_TLS=proxy`), and only joined computers can sign in |
| `status` | Shows the data directory, whether the vault is set up, the key provider, and the listen address |
| `key list`, `key add --provider <provider> ...`, `key remove <id>` | Manages key slots. `key add` takes `--key-file P`, `--credential-name N [--credential-path P]`, `--dpapi-blob P` or `--key-command C` for its provider. Each change is written to `audit_logs` |
| `recovery confirm` | Confirms the recovery code in a terminal |
| `import <backup.ndbackup>` | Restores a desktop backup into an empty data directory through `BackupService.restoreLocalBackup`, using `NALAMDESK_RECOVERY_CODE(_FILE)` or a prompt, and adds the server's key provider as the unlock slot |
| `join-code [--name X] [--minutes N]` | Issues a one-time join code for a computer (15 minutes by default, at most 1440). `start` records what it serves in `<dataDir>/serving.json`, and the code pins exactly that (the self-signed fingerprint, or no pin for an operator certificate or proxy), whatever the admin shell's TLS environment. Refuses until the server has started once. Audited as `JOIN_CODE_ISSUE` |
| `devices list`, `devices revoke <id>` | Lists joined computers, or revokes one and signs out its sessions. Audited as `DEVICE_REVOKE` |
| `backup [--out <file>]` | Writes a recoverable `.ndbackup` (default `<dataDir>/backups/nalamdesk-manual-backup-<stamp>.ndbackup`). Audited as `BACKUP_LOCAL` |
| `restore <file>` | Replaces the live vault with a backup under the run lock, after saving a pre-restore snapshot. Refuses while the server runs. Reads `NALAMDESK_RECOVERY_CODE(_FILE)` or prompts. Audited as `BACKUP_RESTORE` |

Configuration comes from an optional JSON file (`--config` or `NALAMDESK_CONFIG`), overridden by `NALAMDESK_DATA_DIR`, `NALAMDESK_HOST`, `NALAMDESK_PORT`, `NALAMDESK_STATIC_PATH`, `NALAMDESK_KEY_PROVIDER` (`key-file`, `passphrase`, `systemd-creds`, `tpm`, `dpapi` or `kms`), `NALAMDESK_KEY_FILE`, `NALAMDESK_CREDENTIAL_NAME`, `NALAMDESK_CREDENTIAL_PATH`, `NALAMDESK_DPAPI_BLOB` and `NALAMDESK_KEY_COMMAND`. With `systemd-creds`, `tpm` or `dpapi`, `init` creates the credential or blob when it does not exist yet. Secrets are refused in the JSON file. Pass them as `NAME_FILE` (preferred) or `NAME`: `NALAMDESK_PASSPHRASE`, `NALAMDESK_NEW_PASSPHRASE` and `NALAMDESK_ADMIN_PASSWORD`, which needs at least 12 characters. The process runs with umask 077. Cloud pairing, the mailbox, ABDM and scheduled backups run inside the server (#196), one Cloud link per facility (#222), with HIU keys protected by the server's key store. `offsiteTarget` (`folder` or `s3`) copies each scheduled backup off the machine (#223).

### Packaging (#197)

`scripts/package-server.js` packages an existing build (`npm run build:server && npm run build:web`):

- `stage [--bundle-node]`: a self-contained install in `release/server/nalamdesk-server` with only the server's dependencies (`SERVER_DEPENDENCIES`). The build fails if the compiled server requires a package that is in neither that list nor `DESKTOP_ONLY`, so add new server dependencies there.
- `tar`, `deb`, `win-zip`: the Linux tarball, the `.deb` (systemd unit and maintainer scripts in `packaging/server/linux/`) and the Windows zip (WinSW service files in `packaging/server/windows/`; set `WINSW_EXE`). Native modules are built for the Node running the script, which is the Node that gets bundled, so package each OS on that OS.
- `packaging/server/Dockerfile` builds the image from `desktop/`.

`.github/workflows/server-package.yml` builds and smoke-tests all of them: it makes a desktop backup (`packaging/server/smoke/make-desktop-backup.js`), imports it into the installed package, starts the server and signs in. Releases call it from `build.yml` to upload the packages and push `ghcr.io/nalamdesk/nalamdesk-server`. The operator guide is [docs/self-hosting.md](../docs/self-hosting.md).

`ElectronSafeStorageDeviceKeyStore` loads Electron on first use, so the server can import `DeviceKeyStore` without Electron installed.

## Application version
- Settings reads a single IPC, `app:getVersion`, backed by packaged `app.getVersion()` plus `build-identity.json` (commit / CI run id when stamped).
- Development builds append `(development)` to the displayed version.
- A build made from a checkout on your own computer (no `CI`, not a public release) is stamped with the test account's relay, backup and billing addresses. Set a `NALAMDESK_*_URL` variable to use another, or set it empty to leave that service out. `npm start` does not stamp.
- `npm run build` stamps `desktop/build-identity.json`. Feature CI asserts artifact names, electron-builder `latest*.yml`, identity, and displayed version agree (`npm run assert:packaged-version`).

## In-app updates (#43)
Packaged Electron only (`app.isPackaged`). Unpackaged `npm start` skips the updater.

### Feed
- Default: **generic** provider at `https://nalamdesk.com/updates/desktop`. The landing worker (`landing/src/pages/updates/desktop/[file].ts`) streams each file from the public [`nalamdesk/releases`](https://github.com/nalamdesk/releases) GitHub Releases, so hosting can move (R2, another repo) by changing the worker, without an app release.
- Automated Release (`.github/workflows/build.yml`) publishes installers and `latest*.yml` to `nalamdesk/releases` as the `nalamdesk-release-bot` GitHub App (variable `RELEASE_APP_ID`, secret `RELEASE_APP_PRIVATE_KEY`; Contents read/write on that repo only), so releases name no person.
- Override with `NALAMDESK_UPDATE_FEED_URL` (HTTPS directory serving `latest.yml` / `latest-mac.yml` / `latest-linux.yml` plus the packages they name). Plain HTTP is rejected except `localhost` / `127.0.0.1`.
- `NALAMDESK_UPDATE_PROVIDER=generic` without a feed URL disables updates. `NALAMDESK_UPDATE_PROVIDER=github` reads GitHub Releases directly (optional `NALAMDESK_UPDATE_GITHUB_OWNER` / `NALAMDESK_UPDATE_GITHUB_REPO`, default `nalamdesk/releases`).
- Optional: `NALAMDESK_UPDATE_DOWNLOAD_PAGE` (default `https://nalamdesk.com/#get`), opened where the app cannot install in place.

### OS apply paths
| OS | Packaged form | In-app apply |
| --- | --- | --- |
| Windows | NSIS | `electron-updater` `quitAndInstall` |
| macOS | DMG | **Open download page**. Squirrel.Mac needs a signed, notarized app; until then macOS builds do not install in place. |
| Linux | AppImage | `electron-updater` `quitAndInstall` |
| Linux | `.deb` (clinic first-install) | **Open download page** if the running process is not an AppImage, or if the feed has no AppImage. No apt repo. |

Unsigned / checksum-only feeds must not claim full code-signature verification in the UI. `NALAMDESK_UPDATE_RELEASE_SIGNED=1` is a later-PR seam only; this build always reports checksum-only integrity until the updater returns a real verification result.

The updater never wipes, moves, or re-encrypts `userData` / the vault.

## Visit catalogs (#46)
One SQLite migration (`condition_catalog`, `medicine_catalog`, `condition_med_presets`). Visit writes stay denormalized `diagnosis` TEXT + `prescription_json`. IPC extends existing `db:*` / `invokeDbMethod` (Electron and HTTP `/api/ipc`). Doctor/admin can search and Add new during a visit; Settings catalog maintenance is admin-only.

## Clinical Safety, Practitioner Provenance & Actionable Triage (#11, #15, #17, #53)
Migration v11 adds longitudinal records and triage tracking:
- **Practitioner Provenance (`encounters.doctor_id`):** Every consultation requires an active doctor with a valid license (`doctor_license_json`). Delegated authoring (e.g., triage intake by staff) captures both the responsible `doctor_id` and the `author_id`.
- **Longitudinal Safety Profile:**
  - `patient_allergies`: tracks substances, verification status, severity, and reactions.
  - `patient_conditions`: problem list with onset dates, clinical statuses, and ICD-10 codes.
  - `patient_medications`: reconciled active medications.
  - Prescriptions conflicting with active allergies require an explicit clinical override reason (`allergy_override_reason`).
- **Actionable Triage:**
  - `patient_queue.urgency`: 4-tier urgency level (`immediate`, `urgent`, `priority`, `routine`).
  - `queue_triage_history`: audit trail capturing prior/new urgency, required clinical reason, and assessor ID.
  - Queue items preserve triage audit records even after deletion.
- **Physiological Vitals Validation:**
  - Evaluates LOINC/UCUM ranges with unit conversions (°F / °C, kg / lbs).
  - Flags abnormal vitals (hypothermia, fever, hypoxia, tachycardia/bradycardia, hypertension/hypotension) directly in queue queries.

## ABDM is left out of releases

Until NHA approves NalamDesk for production, a public release (`NALAMDESK_PUBLIC_RELEASE=true`) is stamped `abdm: false` in `build-identity.json`: the screens show no ABDM, and the desktop app and NalamDesk Server refuse its calls (`src/shared/features.ts`). Developer builds, test builds and the test server keep it, with the sandbox relay address. After approval, set `ABDM_APPROVED_FOR_PRODUCTION` in `scripts/check-release-addresses.js`.

A public release also offers pairing with NalamDesk Cloud only when it has a relay address, and online booking only when it has that and a booking address (`cloudOffered` in `src/shared/features.ts`). A test or sandbox address is never stamped into one, so both appear on their own once the production addresses are set. Test builds read their own `NALAMDESK_TEST_*_URL` variables (docs/architecture/cloud-relay.md, "Desktop releases").

## ABDM callbacks through the relay (#60, #160)

The desktop exposes no public ABDM routes. The ABDM relay (`cloud/relay`)
receives every gateway callback and HIP data push, seals it to this computer's
key, and stores it in the clinic's mailbox; the mailbox reader saves it to
`abdm_mailbox`, and `AbdmMailboxProcessor` (`src/main/cloud`) applies it:

- **Scan and share** (`/api/v3/hip/patient/share`) becomes a numbered
  `abdm_share_tokens` row (daily sequence, 15-minute expiry), and the desktop
  answers the gateway with the token number through the relay
  (`patient-share/v3/on-share`). The Queue dock refreshes as soon as the main
  process announces the token (`abdm:shareReceived`); its 5s poll stays for
  LAN browsers. A gateway retry with the same `REQUEST-ID` queues no second
  token. Intake still needs an explicit human accept before any patient
  record is created.
- **HIU consent notifications** update the matching consent request and stay
  in the callback inbox; **any other callback** is queued in the inbox under a
  kind named after its path (`hip-consent-request-notify`).
- **HIU data pushes** are decrypted and cached only for a matching granted
  consent, as described under M3.

Each item ends `processed` or `failed` and is never retried, so one bad item
cannot block the rest. Callback paths follow the public v3 docs; reconfirm
them against the sandbox (#152). Without pairing, use the Demo Scan button
under Settings → ABDM to queue a token while the mock gateway is active.

The counter QR encodes `{ app: 'NalamDesk Scan & Share', v: 1, hipId, counterId }`
(facility identity only, no patient data). Configure HIP/counter IDs under
Settings → ABDM, download the QR image, and display the printout at reception.

## ABDM M2: HIP registry, care contexts, inbox, Fidelius transfer (#57, #61–#64)

M2 makes the desktop a Health Information Provider (HIP) on top of the M1
intake track. Schema arrives in migrations v19–v24 (v19 facility/practitioner
registry, v20 care-context linking + callback inbox, v21 inbox LAN grants,
v22 transfer endpoint + recipient key, v23 transfer grants + callback secret +
per-doctor registry, v24 monotonic care-context sequence). v46 clears the
callback secret again: callbacks now arrive sealed through the relay.

- **Registry identity (#57):** `settings` carries `abdm_hip_id`,
  `abdm_counter_id`, `abdm_hfr_id`, `abdm_hip_endpoint`,
  `abdm_recipient_key`, plus per-user
  `abdm_hpr_id`. Profile edits that omit registry IDs must not wipe them
  (clearing goes through an explicit empty string); covered in
  `ClinicalSafety.spec` ("preserves per-doctor registry IDs").
- **FHIR foundation (#61, #62):** zero-dependency FHIR R4 types plus NRCeS
  profile constants in `src/shared/fhir/`. `serializer.ts` builds two
  documents from one encounter: the ABDM OPConsultRecord (ordered sections:
  Complaints → Observations → Diagnosis → Prescription → Advice) and the
  HL7 IPS (LOINC-coded sections). Live reconfirm TODOs mark the HPR/HFR
  identifier system URLs — check them against current ABDM docs before
  certification, don't guess.
- **Care contexts + inbox (#63):** encounters get `OP-YYYY-XXXX` refs from
  the `care_context_seq` counter (never reused after deletes).
  Gateway callbacks from the relay's mailbox are queued in the callback
  inbox; the desk acknowledges each exactly once (`abdmGetInbox` /
  `abdmAckInbox`; nurses read-only).
- **Fidelius transfer (#64):** `FideliusService` does ECDH Curve25519
  direct data-push (`abdmTransferBundle`): fresh ephemeral key per
  transfer, tamper-rejecting envelopes, bounded timeouts. No endpoint
  configured means a flagged loopback receipt, never a silent drop.
- **ABDM through the relay (#160):** `AbdmRelayService` sends every ABHA
  and gateway call as a signed request to the relay (`/abdm/abha/...`,
  `/abdm/gateway/...`), which adds the vendor token and facility headers.
  No ABDM credential is stored on a clinic PC (migration v47 clears the old
  Client ID, secret and gateway choice). Until the computer is paired, or
  while an admin ticks "Use the mock gateway", every flow runs against the
  in-process mock; mock or relay is decided once per operation.

## ABDM M3: HIU consent, inbound records, chart import (#66)

M3 makes the desktop a Health Information User (HIU): with patient consent,
doctors pull outside history into the chart. Schema arrives in migrations
v27–v30 (v27 consent/record tables + HIU keypair columns + key grants, v28
notify dedupe + flow grants, v29 read/clear grants, v30 import grant).

- **HIU identity (`HiuService`):** one-time X25519 keypair per device; the
  private half is keychain-wrapped and never appears in reads, IPC, or LAN. The public half is shareable for incoming pushes.
- **Consent flow:** `abdmHiuRequestConsent` records the request locally
  (mock gateway returns a mock id end-to-end; live calls refuse explicitly
  until gateway certification — never a guessed shape). Gateway
  notifications land on the existing inbox channel with enumerated kinds
  (`consent-granted/denied/expired`, `data-ready`) and `requestId` dedupe
  (including the lost-race path); bookkeeping auto-applies, clinical data
  never does.
- **Inbound pipeline:** HIP data pushes arrive through the relay's mailbox
  (`abdm-data-push` items, up to 100 records each, either `{ requestId,
  records }` or the ABDM `{ transactionId, keyMaterial, entries }` shape) and
  each envelope is decrypted with the HIU key into the
  SQLCipher-encrypted cache with 30-day expiry. `FhirParser`
  (`shared/fhir/parser.ts`) turns document Bundles into the display model;
  foreign profiles degrade to text/warnings, and unreadable single records
  error per-record instead of failing the read.
- **Retention:** expired rows sweep at startup, daily at 03:00, and before
  every read; per-patient explicit wipe is audited (`abdmHiuClearExternalRecords`).
- **Chart surface:** the External tab on the patient chart hosts request,
  fetch, read, and 1-click medication import. Import runs the prescription
  allergy gate server-side (`importExternalMedication`): conflicts need an
  explicit override recorded in audit; active duplicates return as-is.
  Request/fetch/import are doctor/admin; reads follow the inbox split.

## Build & Distribution
Output is `desktop/release/`.

```bash
npm run dist:win     # Windows NSIS installer
npm run dist:mac     # macOS DMG
npm run dist:linux   # Linux .deb (primary clinic artifact) + AppImage (secondary)
```

Linux clinic install is the `.deb`:

```bash
sudo apt install ./nalamdesk-desktop_*_amd64.deb
```

The AppImage requires FUSE 2 (`libfuse.so.2`). If FUSE is missing, use `run-nalamdesk-appimage.sh` (written to `release/` by `scripts/after-all-artifact-build.js` with `LINUX-INSTALL.txt` and `APPIMAGE-FUSE.txt`, and not uploaded to the GitHub Release; fails with an actionable `.deb` message) or install the `.deb`. Do not document or use squashfs extract / `--appimage-extract` as an install path.

## Daily queue tokens

Migration v57 adds `patient_queue.token_no` and `token_date`. `addToQueue` gives every queue entry the next number for its facility and the clinic computer's local date, so numbering starts at 1 each day and a removed entry's number is never reused (a unique index on `facility_id, token_date, token_no` backs this). A confirmed appointment gets its token when it is checked in; `checkInAppointment` returns `tokenNo`, and `getAppointments` carries `token_no`.

- `getQueueBoard` feeds the home page: who is in consultation, who is waiting (queue order), and today's completed tokens.
- `getQueueHistory(date)` lists one day's completed consultations by token for the Queue history page.
- Live refresh: every successful `db:*` call on the clinic computer is published to the API server's `EventHub`, and `EventHub.onPublish` forwards every event to the desktop window (`events:server`, exposed as `window.electron.events.onEvent`). `LiveEventsService` gives pages one subscription that works on the clinic computer, joined computers and browsers.
