---
sidebar_position: 4
---

# Data & Backups

NalamDesk takes data security seriously. We employ a **Privacy-First, Local-First** architecture. This means your patient data resides on your device, encrypted. It is not sent to our servers unless you turn on
[Private Cloud Backup](#private-cloud-backup), which uploads only encrypted backup files.

:::note Using NalamDesk Server?
This page is for a single-computer clinic. A server keeps its own daily
backups, can copy them off-site, and restores from its command line. See
[Server backups and restore](./server/backups-and-restore.md).
:::

## Local Backups
NalamDesk automatically creates an encrypted backup of your database every
day at the time configured under **Settings > Data & Backup > Local Backup
Schedule** (default **1:00 PM**). The app must be open at that time for the
backup to run.

![Settings, Data and Backup tab](/img/nalamdesk-settings-backup.png)
*Backup schedule, health, location, and restore live under Settings, Data and Backup.*

### Default Backup Location
Unless you configure a custom location, backups are stored in the application data folder:

- **Windows**: `C:\Users\<YourUser>\AppData\Roaming\NalamDesk\backups`
- **macOS**: `/Users/<YourUser>/Library/Application Support/NalamDesk/backups`
- **Linux**: `/home/<YourUser>/.config/nalamdesk/backups`

### Retention Policy
Local backups are retained for **30 days**. Older backups are automatically deleted to save space.

### Changing Backup Location
1. Go to **Settings** > **Data & Backup**.
2. Click **Change Location** under the Local Backups section.
3. Select your preferred folder (e.g., an external hard drive or a specific document folder for easier access).

### Backup Health
The Data & Backup screen reports backup health derived from the backup
files on disk: when the last backup ran and whether anything needs
attention. A **Run backup now** action is offered when a problem is found.

## Private Cloud Backup
Where your version of NalamDesk offers it, **Settings > Data & Backup > Private
Cloud Backup** uploads each daily backup to NalamDesk Cloud, stored in India.
It is off until an administrator turns it on.

- **Only your recovery code opens a copy.** The file is encrypted on your
  computer before it leaves. NalamDesk does not have the code and cannot read
  your records or recover a lost code.
- **What NalamDesk can see:** the clinic name and phone number you give, when
  backups arrive, their size and the app version.
- **Turning it on:** enter the clinic name, a phone number and the current
  recovery code. NalamDesk calls to confirm the clinic before the first upload.
  A request not confirmed within 7 days lapses. Turn cloud backup off and on
  again to send a new one.
- **How long copies are kept:** the newest copy is kept; older ones for 30
  days. Turning it off stops uploads and leaves stored copies. Ask
  `hello@nalamdesk.com` to delete them.
- **Space:** each clinic's stored copies can take up to 40 GB together, and one
  file up to 1 GB.
- **After a new recovery code,** cloud backup takes it up when you confirm the
  code. If it could not, the card asks you to enter it. Keep the previous code
  until copies made with it have expired: each copy opens with the code that was
  current when it was made.

The upload runs after the daily backup. Once NalamDesk has confirmed the
clinic, **Back up to cloud now** sends a copy at once. If the computer was off at
the daily time, the upload runs a few minutes after the app is next opened.
Backups made while quitting are not uploaded.

### Restoring on a new computer
On the Welcome screen choose **Restore from the cloud**, enter the recovery
code, download a copy, then restore it. Turn cloud backup on again in Settings
so that the new computer takes over.

### Restoring a Local Backup
1. Go to **Settings** > **Data & Backup** > **Restore from Backup File**
   (the same picker is available on the Welcome screen before login).
2. Click **Choose Backup File…** and pick a `.ndbackup` file.
3. Enter the **Recovery Code** and the current **administrator password**.
   Both are required. There is no reset path: a lost recovery code means
   the backup cannot be restored.
4. Click **Restore Vault**. The app restarts with the restored data.
