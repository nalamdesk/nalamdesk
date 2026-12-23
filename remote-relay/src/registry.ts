// The relay's two files: the labels its operator approved, and which
// installation last held each name, kept so a restored copy of a clinic
// cannot take the name over, also after the relay restarts.

import * as fs from 'node:fs';

export interface Approval {
    approved(label: string): boolean;
}

export const openToAll: Approval = { approved: () => true };

/** One label per line; `#` starts a comment. Read each time, so edits apply at once. */
export function approvedFromFile(file: string): Approval {
    return {
        approved(label) {
            let text: string;
            try {
                text = fs.readFileSync(file, 'utf8');
            } catch {
                return false;
            }
            return text.split('\n').some((line) => line.split('#')[0]!.trim().toLowerCase() === label);
        }
    };
}

export interface Binding {
    installationId: string;
    lastSeen: string;
}

export class Bindings {
    private readonly byLabel = new Map<string, Binding>();

    /** Without a file, bindings last until the relay stops. */
    constructor(private readonly file: string | null) {
        if (!file || !fs.existsSync(file)) return;
        // A damaged file stops the relay: starting empty would let any copy take any name.
        const stored = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, Binding>;
        for (const [label, binding] of Object.entries(stored)) this.byLabel.set(label, binding);
    }

    /** True when `installationId` may hold `label` without confirming a move. */
    mayHold(label: string, installationId: string): boolean {
        const binding = this.byLabel.get(label);
        return !binding || binding.installationId === installationId;
    }

    hold(label: string, installationId: string): void {
        this.byLabel.set(label, { installationId, lastSeen: new Date().toISOString() });
        if (!this.file) return;
        const temp = `${this.file}.tmp`;
        fs.writeFileSync(temp, JSON.stringify(Object.fromEntries(this.byLabel)), { mode: 0o600 });
        fs.renameSync(temp, this.file);
    }
}
