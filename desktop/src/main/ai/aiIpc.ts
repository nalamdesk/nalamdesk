/**
 * The add-on's IPC channels, for this computer's own window only: joined
 * computers and the browser app do not have them. An admin downloads or
 * removes the add-on; a doctor or admin asks it for a summary.
 */

import { AiAddon, type AiAddonStatus } from './AiAddon';
import { AI_MANIFEST } from './aiManifest';
import { LlamaServer } from './LlamaServer';
import { summariseVisits, type PatientSummary } from './summaryService';
import type { SummaryVisit } from './visitSummary';

export interface AiIpcDeps {
    ipcMain: { handle(channel: string, listener: (event: unknown, ...args: any[]) => unknown): void };
    dir: string;
    fetch?: typeof fetch;
    currentUser(): { id: number; role: string } | null | undefined;
    /** Reads through the database's work queue, so a restore waits for it. */
    getVisits(patientId: number): Promise<SummaryVisit[]>;
    audit(userId: number, details: string): void;
    addon?: AiAddon;
    server?: Pick<LlamaServer, 'complete' | 'stop'>;
}

export function registerAiIpc(deps: AiIpcDeps): { stop(): void } {
    const addon = deps.addon ?? new AiAddon({ dir: deps.dir, manifest: AI_MANIFEST, fetch: deps.fetch });
    const server = deps.server ?? new LlamaServer();
    // One summary at a time: the model has a single slot.
    let queue: Promise<unknown> = Promise.resolve();

    const signedIn = (roles?: string[]) => {
        const user = deps.currentUser();
        if (!user) throw new Error('Unauthorized');
        if (roles && !roles.includes(user.role)) throw new Error('Forbidden');
        return user;
    };
    const status = (): AiAddonStatus => addon.status();
    const audit = (userId: number, details: string) => {
        try { deps.audit(userId, details); } catch { /* the database may be closing */ }
    };

    deps.ipcMain.handle('ai:status', () => {
        signedIn();
        return status();
    });
    deps.ipcMain.handle('ai:install', () => {
        const user = signedIn(['admin']);
        audit(user.id, 'Started downloading the AI add-on');
        addon.startInstall((error) => audit(user.id, error ? 'AI add-on download failed' : 'Installed the AI add-on'));
        return status();
    });
    deps.ipcMain.handle('ai:cancel', async () => {
        signedIn(['admin']);
        await addon.cancel();
        return status();
    });
    deps.ipcMain.handle('ai:remove', async () => {
        const user = signedIn(['admin']);
        await server.stop();
        await addon.remove();
        audit(user.id, 'Removed the AI add-on');
        return status();
    });
    deps.ipcMain.handle('ai:summariseVisits', async (_event, patientId: unknown): Promise<PatientSummary> => {
        signedIn(['doctor', 'admin']);
        const id = Number(patientId);
        if (!Number.isInteger(id) || id <= 0) throw new Error('A patient is required.');
        const install = addon.installed();
        if (!install) throw new Error('The AI add-on is not installed.');
        const run = queue.then(async () => {
            // Read again after waiting: the user may have signed out meanwhile.
            signedIn(['doctor', 'admin']);
            return summariseVisits(await deps.getVisits(id), install, (i, messages) => server.complete(i, messages));
        });
        queue = run.catch(() => undefined);
        return run;
    });

    return { stop: () => void server.stop() };
}
