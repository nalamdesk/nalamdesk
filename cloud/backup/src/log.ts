// Metadata only, as in the relay: the shape is fixed, so a name, a phone
// number, a key or a link can never be logged by accident.
export interface BackupLogEntry {
    route: 'enrol' | 'upload' | 'complete' | 'code' | 'copies' | 'download';
    backupId?: string;
    status: number;
    code?: string;
}

export type BackupLogger = (entry: BackupLogEntry) => void;

export const stdoutLogger: BackupLogger = (entry) => {
    process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
};
