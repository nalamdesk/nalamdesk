/**
 * Opens a web link in the person's own browser when a desktop shell is in
 * the way: the single-PC app and a joined computer expose it under
 * different names, and a joined computer refuses new windows outright.
 * In a plain browser the link's own `target="_blank"` does the job.
 * Resolves false when the shell could not open it, so the caller can say so.
 */
export async function openInBrowser(event: Event, url: string): Promise<boolean> {
    const bridge = (globalThis as any).electron;
    const open = bridge?.utils?.openExternal ?? bridge?.openExternal;
    if (!open) return true;
    event.preventDefault();
    try {
        await open(url);
        return true;
    } catch {
        return false;
    }
}
