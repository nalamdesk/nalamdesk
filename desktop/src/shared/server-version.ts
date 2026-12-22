// What the Server version card shows. Served by NalamDesk Server, read by the
// renderer.

export interface AvailableVersion {
    version: string;
    /** What is new, in a few lines. Hosted clinics only. */
    notes: string | null;
    /** Where the release is described. Self-hosted servers only. */
    notesUrl: string | null;
    security: boolean;
    /** When a hosted clinic is upgraded if nobody chose earlier (ISO time). */
    deadline: string | null;
}

export interface VersionResult {
    version: string;
    outcome: 'changed' | 'returned' | 'failed';
    at: string;
}

export type ServerInstall = 'docker' | 'deb' | 'windows';

export interface ServerVersionStatus {
    current: string;
    /** "hosted": we run the server and upgrade it. "self": whoever installed it does. */
    hosting: 'hosted' | 'self';
    available: AvailableVersion | null;
    /** Hosted: the upgrade an admin has asked for and that has not started. */
    scheduled: { version: string; at: string } | null;
    /** Hosted: how the last change of version ended. */
    last: VersionResult | null;
    /** Self-hosted: how the server was installed. */
    install: ServerInstall | null;
    /** Self-hosted: whether the server asks nalamdesk.com for new releases. */
    checkEnabled: boolean;
    /** Set when NALAMDESK_UPDATE_CHECK=off, so the card cannot turn it on. */
    checkLocked: boolean;
    checkedAt: string | null;
}
