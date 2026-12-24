/**
 * Opens a web link in the person's own browser when a desktop shell is in
 * the way: the single-PC app and a joined computer expose it under
 * different names, and a joined computer refuses new windows outright.
 * In a plain browser the link's own `target="_blank"` does the job.
 */
export function openInBrowser(event: Event, url: string): void {
    const bridge = (globalThis as any).electron;
    const open = bridge?.utils?.openExternal ?? bridge?.openExternal;
    if (!open) return;
    event.preventDefault();
    void open(url);
}
