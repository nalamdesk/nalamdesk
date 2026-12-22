// The releases hosted clinics are offered (releases.json), checked before they
// reach a host. The repository is public, so the file never names a clinic.

export interface Release {
    /** vX.Y.Z */
    version: string;
    /** The multi-arch digest of ghcr.io/nalamdesk/nalamdesk-server:<version>. */
    digest: string;
    /** Shown to clinic admins. */
    notes: string;
    security: boolean;
    /** "test" clinics only, or everyone. */
    audience: 'test' | 'all';
    /** The day (UTC) it was offered to everyone; the upgrade deadline counts from it. */
    offeredToAll?: string;
    /** Days a clinic may wait for a security fix, if fewer than 7. */
    deadlineDays?: number;
}

const FIELDS = new Set(['version', 'digest', 'notes', 'security', 'audience', 'offeredToAll', 'deadlineDays']);

export function parseReleases(text: string): Release[] {
    const file = JSON.parse(text) as { releases?: unknown };
    if (!Array.isArray(file.releases) || Object.keys(file).length !== 1) throw new Error('releases.json is {"releases": [...]}.');
    const seen = new Set<string>();
    return file.releases.map((entry: Record<string, unknown>) => {
        const fail = (why: string): never => { throw new Error(`releases.json, ${String(entry?.['version'])}: ${why}`); };
        const unknown = Object.keys(entry).filter((key) => !FIELDS.has(key));
        if (unknown.length) fail(`unknown field "${unknown[0]}"`);
        const { version, digest, notes, security, audience, offeredToAll, deadlineDays } = entry;
        if (typeof version !== 'string' || !/^v\d+\.\d+\.\d+$/.test(version)) fail('version is vX.Y.Z');
        if (seen.has(version as string)) fail('listed twice');
        seen.add(version as string);
        if (typeof digest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(digest)) fail('digest is sha256:<64 hex digits>');
        if (typeof notes !== 'string' || !notes.trim() || notes.length > 500) fail('notes are 1 to 500 characters');
        if (typeof security !== 'boolean') fail('security is true or false');
        if (audience !== 'test' && audience !== 'all') fail('audience is "test" or "all"');
        const day = typeof offeredToAll === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(offeredToAll)
            && new Date(`${offeredToAll}T00:00:00Z`).toISOString().startsWith(offeredToAll);
        if (audience === 'all' && !day) fail('offeredToAll is the date, YYYY-MM-DD, it was offered to everyone');
        if (audience === 'test' && offeredToAll !== undefined) fail('offeredToAll is only for audience "all"');
        if (deadlineDays !== undefined && !(security === true && Number.isInteger(deadlineDays) && (deadlineDays as number) >= 1 && (deadlineDays as number) <= 7)) {
            fail('deadlineDays is 1 to 7, for a security fix');
        }
        return entry as unknown as Release;
    });
}
