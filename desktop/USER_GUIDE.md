# NalamDesk User Guide 📖

Welcome to **NalamDesk**, your secure, offline-first Clinic Management System. This guide will help you set up and use the application effectively.

## 🚀 Getting Started

### 1. Installation
*   **Windows:** Download the installer (`.exe`) and follow the on-screen prompts.
*   **macOS:** Download the `.dmg`, open it, and drag NalamDesk into Applications.
*   **Linux (clinic install):** Download the `.deb` package and install it. Do not extract an AppImage.
    ```bash
    sudo apt install ./nalamdesk-desktop_*_amd64.deb
    ```
    If `apt` is unavailable:
    ```bash
    sudo dpkg -i nalamdesk-desktop_*_amd64.deb
    sudo apt-get install -f
    ```
    Then launch **NalamDesk** from the applications menu.
*   An AppImage may be published as a secondary artifact. It requires FUSE 2 (`libfuse.so.2`). If it fails to start, install the `.deb` — do not extract the squashfs.

### One computer, or a NalamDesk Server
*   **One computer:** the app sets up its own encrypted vault (below).
*   **Several computers:** run [NalamDesk Server](../docs/self-hosting.md) on one machine. On each computer, choose **Connect this computer to it** on the welcome screen and enter the server address, a join code from an admin, and a name for the computer. Joined computers keep no patient records and need to reach the server to work. Staff can also use a browser at the server's address.

### 2. First Run & Security
*   **Create administrator password:** On first launch, the setup wizard creates the encrypted vault on this device and an administrator login.
*   **Linux keyring:** Vault encryption uses the system keyring (`gnome-libsecret`). Install `libsecret-1-0` and `gnome-keyring` if setup reports `ENCRYPTION_UNAVAILABLE`. Do not use `--password-store=basic`.
*   **Recovery code:** Save the recovery code shown at the end of setup. It is required to recover the device.
*   **Login:** Sign in with your username and password. Logout clears the main-process session so the previous role cannot be reused.

### On a phone
If your clinic runs NalamDesk Server with a trusted certificate, you can add NalamDesk to your phone's home screen. Sign in using the phone's browser, open the menu at the top right and choose **Install on this phone**.

*   **Android (Chrome):** open the browser menu, then tap **Add to Home screen** or **Install app**.
*   **iPhone (Safari):** tap **Share**, then **Add to Home Screen**, then **Add**. The installed app keeps its own storage, so if it asks for a join code, get a new one from an admin and join inside the installed app.
*   You still need the clinic server and your sign-in. Closing the app can sign you out.
*   If the phone cannot reach the server, an open app shows a connection message. If the app was closed, the browser shows its own offline page instead.
*   A prescription PDF that you download is saved on the phone, outside NalamDesk. Delete it when you no longer need it.

---

## 🩺 Features Overview

### 1. Patient Management
*   **Search:** Use the search bar to find patients by Name or Mobile Number.
*   **Registration:** Click **"New Patient"** to register a walk-in patient. All standard fields (Name, DOB, Mobile, etc.) are available.
*   **Edit:** You can update patient details at any time from their profile.

### 2. Queue & Triage Management
*   **Live Queue & Triage Urgency:** The dashboard displays patients ordered by actionable clinical urgency:
    *   🔴 **Immediate (Red):** Life-threatening conditions requiring emergency consultation.
    *   🟠 **Urgent (Orange):** Serious illness or pain needing prompt assessment.
    *   🔵 **Priority (Blue):** Non-urgent but requiring prioritized consultation.
    *   ⚪ **Routine (Green):** Standard walk-in or follow-up visits.
*   **Triage Reassessment:** Clinicians and intake staff can reassess queue urgency at any time by selecting the urgency badge and entering a mandatory clinical rationale. An immutable audit trail of all triage changes is maintained.
*   **Abnormal Vitals Alerts:** Out-of-range vital signs (severe hypertension, fever, hypoxia <92% SpO2, tachycardia/bradycardia) are highlighted directly on the queue badge.
*   **Status Indicators:**
    *   🟢 **Waiting:** Patient is in the lobby.
    *   🟡 **In-Consult:** Patient is currently seeing the doctor.
    *   ✅ **Completed:** Consultation finished.

### 3. Doctor's Workbench & Clinical Safety
*   **Practitioner Provenance & Licensing:** Every consultation is strictly bound to an active, licensed medical practitioner whose registration and council credentials appear on final prescriptions and encounters.
*   **Longitudinal Patient Safety Profile:**
    *   **Allergies:** Recorded with substance, criticality, and reaction details.
    *   **Conditions (Problem List):** Active and chronic conditions tracked with onset date and ICD-10 coding.
    *   **Medication Reconciliation:** Patient medications automatically sync upon consultation completion, avoiding duplicate active entries.
*   **Real-Time Prescribing Safety Checks:**
    *   When adding or saving medicines conflicting with a patient's active allergies, the system flags the conflict and blocks submission unless the doctor provides an explicit clinical override rationale.
*   **Timeline:** View a patient's entire medical history (previous visits, prescriptions) in a chronological timeline.
*   **Prescription Pad:**
    *   **Diagnosis:** Typeahead against the clinic condition catalog. Use **Add new** if the term is missing — the visit is never blocked.
    *   **Presets:** Choosing a condition can fill a clinic-configured medicine set. Edit or remove lines before save.
    *   **Medicines:** Typeahead against the medicine catalog, with **Add new** on the go.
    *   **Complete lines:** Each medicine needs a dose, form, route, frequency and duration (a STAT dose needs no duration). A line that is missing something, or gives a form by a route it can't take (a tablet by IV), shows the problem under the row, and the visit can't be finished until it is fixed. Empty rows are ignored.
    *   **Quantity and refills:** Tablets and capsules on a finite course get a quantity worked out from the schedule and duration. Type a number to use your own. Refills default to 0.
    *   **Free text:** A medicine typed in without picking it from the catalog is kept, and is marked **Free text** so it is never mistaken for a catalog medicine.
    *   **Prescription number:** Finishing the visit issues the prescription with its own number (for example `RX-100001`), your name and registration, and the date. The visit shows every version with its status.
    *   **Changing a finished prescription:** Edit the visit and choose **Update Record**. You are asked for a reason, the old version is cancelled, and a new version is issued under your name that names the one it replaces. **Cancel prescription** ends it with a reason. Either way the old version stays in the record, and medicines that are no longer prescribed stop showing as current.
    *   **Print:** Click "Print" (or "Download PDF" on a past visit) to print the stored prescription with the clinic, doctor, patient and prescription number. Every print after the first is marked as a copy. A print taken before the visit is finished is marked provisional.

### WhatsApp confirmations and reminders
*   On **Appointments**, each upcoming booking with a mobile number has a **WhatsApp** button. After you accept an online request, the same button appears above the request list.
*   WhatsApp opens with the message typed. Read it, change it if you like, and press send. The computer needs WhatsApp or WhatsApp Web signed in to the clinic's number.
*   For tomorrow's reminders, pick tomorrow's date on **Appointments** and send one for each patient. Send only to patients who agreed to receive messages.

### 4. Online Booking (Cloud Sync) ☁️
Online booking and pairing with NalamDesk Cloud are not offered to the public yet, so released versions show neither. What follows applies to test builds.

*   **Overview:** NalamDesk allows patients to book appointments online via a public link. These appointments automatically appear in your Desktop App.
*   **How to Enable:**
    1.  Pair the facility with NalamDesk Cloud in **Settings → General → NalamDesk Cloud** (HFR facility ID, then the code sent to the HFR contact).
    2.  Turn on the **Online booking** toggle on the same card. Each facility has its own listing.
*   **The Flow:**
    1.  **Patient Books:** Uses your public link to book a slot.
    2.  **Sync:** The appointment appears on your **Dashboard** under "Today's Appointments" in ~30 seconds.
    3.  **Check-In:** 
        *   When the patient arrives, click **"Check In"** on the Dashboard card.
        *   **Validation:** If it's a new patient, you will be prompted to verify/fill missing details (Age/Gender).
        *   **Queue:** Once validated, the patient is added to the **Live Queue** and status updates to "Checked In".

### 5. ABDM Integration (India)
NalamDesk is not yet approved for production ABDM, so released versions are built without it: there is no ABDM tab, health ID linking, outside records or sharing. What follows applies to test builds. You can still record a patient's ABHA number on their chart.

*   **One-time setup (Settings → ABDM):** Enter the facility IDs issued to the clinic — HIP ID, counter ID, HFR (facility) ID and the doctors' HPR (practitioner) IDs. Each doctor keeps their own HPR ID even when other profile fields are edited. ABDM is reached through NalamDesk Cloud, so no ABDM password is entered here: until this computer is paired (Settings → General) the gateway stays in mock mode and everything keeps working offline.
*   **ABHA creation:** New ABHA numbers are created from an **Aadhaar number** only (ABDM v3), with an OTP to the Aadhaar-linked mobile. Existing ABHA numbers and addresses can be linked to a chart.
*   **Closing part way:** Clicking outside the health ID dialog does not close it. Closing it with the X, Done or Escape asks first, and **Finish setup** on the chart carries on from the same step for 30 minutes. Signing out or closing the app loses the place; Aadhaar numbers and codes are never kept.
*   **Per facility:** Each facility pairs with NalamDesk Cloud on its own HFR ID and acts with its own HIP ID, so ABDM requests go out as the facility you are working in.
*   **Scan & Share counter:** The ABDM tab shows a counter QR encoding the clinic identity (no patient data). Print it and display it at reception. When a patient scans it at the counter, their token appears in the **Incoming Scans** dock on the Queue page — press Space or tap the token for 1-click check-in. If details are incomplete the patient chart opens to finish them and the token stays pending.
*   **Care contexts:** Every completed encounter automatically gets a yearly reference like `OP-2026-0001`, visible on the visit. References never repeat, even if an encounter is deleted.
*   **Callback inbox:** Messages from the ABDM gateway reach this computer through NalamDesk Cloud once this computer is paired (Settings → General), land in the inbox, and are acknowledged exactly once. A patient's scan shows in the Incoming Scans dock within seconds.
*   **Secure transfer:** From the patient chart you can push an encrypted bundle to the configured hospital endpoint (Fidelius end-to-end encryption). With no endpoint configured the transfer runs as a local loopback receipt for testing.
*   **Outside records (consent-based):** From the patient chart, open the **External** tab and request records from another facility — pick the record types and date range, and the patient approves the request in their own health app. Once granted, fetch the records into the clinic vault: diagnoses, medications, observations, and allergies noted outside appear on the tab. A medication can be imported into the active list with one tap; conflicting imports are blocked unless the doctor records an explicit override, exactly like prescribing. Cached outside records expire after 30 days and can be cleared at any time.

---

## ⚙️ Settings

### General
*   **Theme:** Switch between Light, Dark, and High-Contrast modes.
*   **Clinic Details:** Update your clinic's name and address (appears on prescriptions).
*   **Application version:** The Settings footer shows the packaged application version from Electron (`app.getVersion()`), plus a short commit when the build embeds one. Development builds are labeled `(development)`.
*   **AI features (optional add-on):** Off until an administrator presses **Download** under Settings → General (about 415 MB; about 700 MB of memory while working). It adds **Summarise** to the consultation screen, which lists the latest earlier visits with their date, diagnosis and medicines as recorded, and shortens long notes. A line marked **AI** only crosses words out of the doctor's notes, but it can leave out something important, so check the full notes. It runs on this computer, saves nothing to the record and gives no advice. **Remove** deletes it. It is not available on joined computers or in the browser.
*   **Updates:** Packaged desktops check for a newer approved build on launch and from **Settings → Check for updates**. If one is available you see the current and new version, optional notes, and **Update now** / **Later**. Later keeps the running app. A failed check or download shows a plain error and does not touch the vault. Unsigned or checksum-only feeds do **not** claim full signature verification.
*   **Catalogs:** Administrators maintain diagnosis and medicine inventories (and condition→medicine presets) under **Settings → Catalogs**. Soft-retire hides a term from typeahead; past visit text is unchanged.

### Facilities
*   **Several clinics or a hospital:** Organisation admins manage branches under **Settings → Facilities**. Each facility has a code, a name, a type (clinic or hospital), its own letterhead details and its own ABDM HFR and HIP IDs. Closing a facility stops staff signing in or working there; its records are kept and it can be reopened.
*   **Departments:** Clinics work as one General OPD. Set a facility's type to Hospital to add departments such as Orthopaedics or Emergency.
*   **Staff access:** The Staff access table sets each person's role at each facility, or **No access**. Organisation admins are admins at every facility. A new staff member gets their role at the facility they were created in.
*   **Numbering:** Invoices, receipts and refunds are numbered per facility. The main facility keeps `INV-100001` / `RCP-100001`; a branch with code `ANN` numbers `ANN-INV-2026-000001`, `ANN-RCP-2026-000001` and `ANN-RFD-2026-000001`, restarting each year.
*   **Signing in and switching:** Staff who work at more than one facility pick one after signing in (the last one they used is preselected) and can switch from the top bar at any time. Switching reloads the app in the new facility with the role held there. Someone with no role at any open facility cannot sign in and is told to ask an administrator.

### Computers (NalamDesk Server)
*   **Settings → Computers** (browser and joined computers) issues join codes, lists joined computers with when they were last seen, and removes a lost or retired one. **Disconnect this computer** on the sign-in screen takes a computer off the server.
*   An admin on any joined computer can manage users, facilities, Cloud pairing and ABDM, and see and run server backups. Restore happens on the server with `nalamdesk-server restore`.

### Data Management
*   **Backup:** Automated daily backups are saved locally (Settings → Data & Backup). Retention is 30 days.
*   **Restore (after first run):** Settings → **Data & Backup** → **Restore from Backup File**. Choose a `.ndbackup`, enter the Recovery Code and the current administrator password. This is the same gated restore as the Welcome screen; the app restarts after a successful restore.
*   **Crash Reporting:** If the application closes unexpectedly, you will see a popup asking to "Save Crash Report". Please save this file and email it to support for analysis. Your data remains private; the report only contains error details, not patient records.

---

## ❓ FAQ

**Q: Is my data safe?**
A: Yes. Your data is stored **locally** on your device and encrypted with your password. Even if you use Cloud Sync, only appointment details are temporarily synchronized; your core medical records remain offline and encrypted.

**Q: Can I use NalamDesk without internet?**
A: **Yes!** NalamDesk is "Offline-First". You can do everything (Queue, Consult, Print) without internet. You only need internet if you want to receive Online Bookings.

**Q: I forgot my password.**
A: Unfortunately, there is no reset. Since we don't store your password, we cannot recover it. Please keep it safe.
