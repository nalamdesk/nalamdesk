// A server that stores no key for its vault (hosted clinics). It starts
// locked, and once the clinic unlocks it the key lives only in this process's
// memory, until the process ends.

export class ServerLock {
    private opened = false;
    private opening = false;

    /** `open` unlocks and prepares the vault; it throws and leaves it closed when it cannot. */
    constructor(private readonly open: (recoveryCode: string) => Promise<void>) { }

    get locked(): boolean {
        return !this.opened;
    }

    /** One attempt runs at a time: each one costs an Argon2 derivation and may migrate the database. */
    async unlock(recoveryCode: string): Promise<void> {
        if (this.opened) return;
        if (this.opening) throw new Error('UNLOCK_IN_PROGRESS');
        this.opening = true;
        try {
            await this.open(recoveryCode);
            this.opened = true;
        } finally {
            this.opening = false;
        }
    }
}
