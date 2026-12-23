export const BACKUP_LIMITS = {
    /** One backup file. A clinic with 20,000 visits makes about 65 MB. */
    maxUploadBytes: 1024 * 1024 * 1024,
    uploadsPerDay: 6,
    /** Every stored copy of one clinic together. A daily 1 GiB backup needs 31 GiB. */
    maxStoredBytes: 40 * 1024 * 1024 * 1024,
    downloadsPerDay: 50,
    enrolPerIpPerHour: 5,
    enrolPerIpPerDay: 20,
    /** New folders from one address (an IPv6 /64 counts as one) in a week. */
    newClinicsPerIpPerWeek: 3,
    /** A sign-up nobody approves lapses after this, so a flood clears itself. */
    pendingDays: 7,
    /** Clinics approved or waiting. Raise it as the service grows. */
    maxClinics: 500,
    /** Waiting for approval at once, so strangers cannot bury real requests. */
    maxPending: 200,
    /** Recovery codes per folder: the current one and a few rotated out. */
    maxRestoreKeys: 10,
    uploadUrlSeconds: 15 * 60,
    /** Only has to start the download, so a leaked or reused link is soon dead. */
    downloadUrlSeconds: 2 * 60,
    clockSkewMs: 5 * 60 * 1000,
    /** Copies replaced by a newer one are deleted after this; the newest is kept. */
    keepDays: 30
};
