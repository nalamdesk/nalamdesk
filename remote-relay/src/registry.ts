// The relay's two files: the labels its operator approved, and which
// installation last held each name, kept so a restored copy of a clinic
// cannot take the name over, also after the relay restarts.

import * as fs from 'node:fs';

export interface Approval {
    approved(label: string): boolean;
}

export const openToAll: Approval = { approved: () => true };

/**
 * One label per line; `#` starts a comment. Read each time, so edits apply at
 * once. A file that cannot be read, such as one being replaced, leaves the last
 * list in force; to serve nobody, empty it.
 */
export function approvedFromFile(file: string, unreadable: (message: string) => void = () => undefined): Approval {
    let text = '';
    let failing = false;
    return {
        approved(label) {
            try {
                text = fs.readFileSync(file, 'utf8');
                failing = false;
            } catch (error) {
                if (!failing) unreadable((error as Error).message);
                failing = true;
            }
            return text.split('\n').some((line) => line.split('#')[0]!.trim().toLowerCase() === label);
        }
    };
}

export interface Binding {
    installationId: string;
    lastSeen: string;
}

/** A name not used for this long is forgotten. */
const FORGET_AFTER_MS = 180 * 24 * 60 * 60_000;
/** Keys cost nothing to make, so an open relay remembers only so many names. */
export const MAX_BINDINGS = 10_000;
/** How stale `lastSeen` may get before the file is written for it alone. */
const SEEN_EVERY_MS = 24 * 60 * 60_000;

export class Bindings {
    private readonly byLabel = new Map<string, Binding>();

    /** Without a file, bindings last until the relay stops. */
    constructor(private readonly file: string | null, private readonly now: () => number = Date.now, private readonly max = MAX_BINDINGS) {
        if (!file || !fs.existsSync(file)) return;
        // A damaged file stops the relay: starting empty would let any copy take any name.
        const stored = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, Binding>;
        // Least recently seen first, the order in which they are forgotten.
        for (const [label, binding] of Object.entries(stored).sort((a, b) => a[1].lastSeen.localeCompare(b[1].lastSeen))) {
            this.byLabel.set(label, binding);
        }
    }

    /** True when `installationId` may hold `label` without confirming a move. */
    mayHold(label: string, installationId: string): boolean {
        const binding = this.byLabel.get(label);
        return !binding || this.expired(binding) || binding.installationId === installationId;
    }

    /** Records that the clinic is using the name now. */
    hold(label: string, installationId: string): void {
        const binding = this.byLabel.get(label);
        const seen = binding ? Date.parse(binding.lastSeen) : 0;
        if (binding?.installationId === installationId && this.now() - seen < SEEN_EVERY_MS) return;
        this.byLabel.delete(label);
        this.byLabel.set(label, { installationId, lastSeen: new Date(this.now()).toISOString() });
        for (const [other, old] of this.byLabel) {
            if (this.byLabel.size <= this.max && !this.expired(old)) break;
            this.byLabel.delete(other);
        }
        if (!this.file) return;
        const temp = `${this.file}.tmp`;
        fs.writeFileSync(temp, JSON.stringify(Object.fromEntries(this.byLabel)), { mode: 0o600 });
        fs.renameSync(temp, this.file);
    }

    private expired(binding: Binding): boolean {
        return this.now() - Date.parse(binding.lastSeen) > FORGET_AFTER_MS;
    }
}
