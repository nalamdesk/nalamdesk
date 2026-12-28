/**
 * The connector's sealed device on Node: the records code on this computer's
 * own copy, saved through the journal like any phone's. Bundled for the
 * desktop app's main process by `scripts/build-sealed.js`.
 */
import * as path from 'node:path';
import type { ConnectorDevice, ConnectorModule, ConnectorOptions } from '../../shared/sealed/connector';
import { decodeTicket } from '../../shared/sealed/ticket';
import { watchUse } from '../device/device-use';
import { JournalClient } from '../device/journal-client';
import { SealedDevice } from '../device/sealed-device';
import { loadSqlite } from '../engine/load-sqlite';
import { checkCloud, connectorCloud } from './connector-cloud';
import { FileStore } from './file-store';
import { acceptJoinCode, identity, joinRequest, loadIdentity } from './identity';

export { acceptJoinCode, joinRequest };

export async function openConnector(options: ConnectorOptions): Promise<ConnectorDevice> {
    // Refused before anything is opened or sent.
    checkCloud(options);
    let cloud: ReturnType<typeof connectorCloud> | null = null;
    const refresh = () => void cloud?.refresh().catch((error) => console.warn('[sealed] the clinic computer could not read the records', error));
    const me = await loadIdentity(options.dir, options.keyStore);
    if (!me?.ticket) throw new Error('This computer does not belong to an organisation yet');
    const { clinic, seen, keys, devices, former } = decodeTicket(me.ticket);
    const device = new SealedDevice({
        sqlite3: await loadSqlite(), clinic, device: me.device, signingKey: me.signingKey, boxKey: me.boxKey,
        keys, devices, former, seen,
        journal: new JournalClient({ origin: options.service, clinic, device: me.device, signingKey: me.signingKey, fetch: options.fetch }),
        store: new FileStore(path.join(options.dir, clinic)),
        onChange: () => { refresh(); options.onChange?.(); },
        onAlarm: options.onAlarm
    });
    const { offline } = await device.open();
    void device.listen();
    cloud = connectorCloud(device, options);
    refresh();
    const stopWatching = watchUse(device);
    void device.answer(cloud.handle, { aheadSeconds: options.aheadSeconds });
    return {
        id: me.device,
        offline,
        get at() { return device.at; },
        call: (method, args, actor) => device.call(method, args, actor),
        close: () => {
            cloud?.stop();
            stopWatching();
            device.close();
        }
    };
}

const module_: ConnectorModule = { identity, joinRequest, acceptJoinCode, openConnector };
export default module_;
