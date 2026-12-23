export const BACKUP_LIMITS = {
    /** One backup file. A clinic with 20,000 visits makes about 65 MB. */
    maxUploadBytes: 1024 * 1024 * 1024,
    uploadsPerDay: 6,
    downloadsPerDay: 50,
    enrolPerIpPerHour: 5,
    enrolPerIpPerDay: 20,
    /** Clinics on the list, approved or waiting. Raise it as the service grows. */
    maxClinics: 500,
    /** Waiting for approval at once, so strangers cannot bury real requests. */
    maxPending: 50,
    /** Recovery codes per folder: the current one and a few rotated out. */
    maxRestoreKeys: 10,
    uploadUrlSeconds: 15 * 60,
    downloadUrlSeconds: 15 * 60,
    clockSkewMs: 5 * 60 * 1000,
    /** Copies replaced by a newer one are deleted after this; the newest is kept. */
    keepDays: 30
};
