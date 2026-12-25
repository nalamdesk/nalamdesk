import { describe, expect, it, vi } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ConnectorModule } from '../../shared/sealed/connector';
import { connectorHost } from './connector-host';

describe('the connector at start', () => {
    it('is tried again when this computer cannot yet be read, and opens without a tray', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const identity = vi.fn(async () => ({ device: 'connector-000000', joined: true }));
        identity.mockRejectedValueOnce(new Error('the keychain is locked'));
        const openConnector = vi.fn(async () => ({ offline: false, close: () => undefined }));
        const host = connectorHost({
            dir: path.join(os.tmpdir(), 'no-connector'), keyStore: {} as never, service: 'http://127.0.0.1', name: 'Desk',
            load: async () => ({ identity, openConnector }) as unknown as ConnectorModule,
            onHold: () => { throw new Error('no tray here'); },
            retryMs: 10
        });
        await host.start();
        expect(openConnector).not.toHaveBeenCalled();
        await vi.waitFor(async () => expect((await host.status()).state).toBe('running'));
        await host.close();
    });
});
