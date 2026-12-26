/**
 * Choosing the clinic computer from its own window: the desktop app makes the
 * connector's keys, the records worker approves them like any device's, and the
 * choice is saved in the records.
 */
import type { ClinicComputer, DesktopConnector } from '../../shared/sealed/connector';
import type { Operations } from '../worker/protocol';

export type AskRecords = <K extends keyof Operations>(op: K, arg: Operations[K]['arg']) => Promise<Operations[K]['result']>;

export function clinicComputer(records: AskRecords, desktop?: DesktopConnector): ClinicComputer {
    return {
        async status() {
            const chosen = await records('connector', undefined);
            return { chosen, here: desktop ? await desktop.status() : null };
        },

        async choose() {
            if (!desktop) throw new Error('Choose the clinic computer in the desktop app, on that computer');
            let here = await desktop.status();
            const { current } = await records('devices', undefined);
            const usable = (here.state === 'running' || here.state === 'offline') && current.includes(here.device!);
            if (!usable) {
                // Keys left from an earlier try, or from before it was removed, are not used again.
                if (here.device) {
                    if (current.includes(here.device)) await records('remove', { device: here.device });
                    await desktop.stop();
                }
                const { ticket } = await records('approve', { request: await desktop.request(), name: 'Clinic computer' });
                await desktop.join(ticket);
                here = await desktop.status();
                if (!here.device || here.state === 'failed') throw new Error(here.problem || 'This computer could not be set up');
            }
            await records('chooseConnector', { device: here.device!, label: here.name });
        },

        async remove() {
            const chosen = await records('connector', undefined);
            await records('removeConnector', undefined);
            if (desktop && chosen && (await desktop.status()).device === chosen.device) await desktop.stop();
        }
    };
}
