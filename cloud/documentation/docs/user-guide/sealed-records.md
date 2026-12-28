---
sidebar_position: 8
# Left out of the published site until sealed records are switched on.
draft: true
---

# Sealed records

With sealed records, your records are end-to-end encrypted. The hosted service
stores them and holds no key to open them: only your organisation's own devices
can.

## Setting up an organisation

You need an invitation, which works once. Open NalamDesk's sign-in page, choose
**Set up a new organisation**, enter the invitation and create the first
administrator. You are given an **Organisation ID** of 12 digits and five
**recovery codes**.

Download the codes as a PDF or print them: all five fit on one page. Keep that
page away from your devices. If every device is lost, any one code brings the
records back, and whoever holds one can open them. Each code works once. If you
lose every device and every code, nobody can open the records, including us.

## Adding a device

Add the person under **Settings → Users** first. On the new device, sign in with
the Organisation ID, their username and their password. An administrator then
sees the device under **Settings → Devices**, chooses **Check it** and, if both
screens show the same number, chooses **Allow**. On the new device, choose
**The numbers match**. This is needed once on each device.

After that the device asks only for a username and password.

Keep every device's disk encrypted and give it a screen lock. What NalamDesk
keeps on a device is only as safe as the device.

## Removing a device

Under **Settings → Devices**, choose **Remove**. It gets nothing saved from then
on, and can no longer open what it had already fetched. The optional clinic
computer is the exception: it can still open its own copy.

Remove a lost or stolen device at once. One that nobody opens for 30 working days
is removed by itself, the next time an administrator is signed in. Days on which
nobody used NalamDesk do not count.

## Answering ABDM when NalamDesk is closed

Patients and other hospitals can ask at any hour. On one or two Android phones or
computers that stay on and online, open **Settings → Devices** and turn on
**Answer ABDM when NalamDesk is closed**. The device wakes for a moment, answers
and shows a quiet notification. It is offered once the facility is paired.

## Forgotten passwords

An administrator gives a member of staff a temporary password under **Settings →
Users**. An administrator who forgot their own chooses **Administrator forgot
their password?** on the sign-in screen and uses a recovery code.

## The clinic computer

ABDM and online booking need one computer that stays on. An administrator opens
**Settings → General** on that computer's NalamDesk app and chooses **Use this
computer**, then pairs it with NalamDesk Cloud there.

- Every device in your organisation can then use ABDM and online booking. If the clinic
  computer is off or offline, they are told so.
- Closing its window leaves NalamDesk running in the tray. Quitting it stops ABDM
  and online booking until it is opened again.
- Records fetched from other hospitals through ABDM are kept on that computer
  only, and are removed when the patient's consent ends.

## Not available yet

Backups and cloud backup, joining computers to a server, and server updates. An
administrator can export the records under **Settings → Devices** and keep the
file safe.
