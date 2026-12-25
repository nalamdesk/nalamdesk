/**
 * Loads the connector's device, which is built apart from the app: an ES
 * module, because SQLite's WebAssembly build is one.
 */
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ConnectorModule } from '../../shared/sealed/connector';

export async function loadConnector(): Promise<ConnectorModule> {
    const bundle = path.join(__dirname, '../../sealed-connector/device.mjs');
    const loaded = await import(pathToFileURL(bundle).href);
    return loaded.default;
}
