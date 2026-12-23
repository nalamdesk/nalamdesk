// Gives the server this computer's public key, at every start. Computers that
// joined before keys existed register one this way, and so does a server
// restored from a backup made before the registration.

import type { ServerTransport } from '../../shared/server-client';
import { PROTOCOL_HEADER, PROTOCOL_VERSION } from '../../shared/protocol';
import { createDeviceKey, devicePublicKey } from '../../shared/device-key';
import type { ServerConnection } from './connection-store';

export type KeyRegistration = 'registered' | 'refused' | 'unavailable';

/**
 * `save` runs before anything is sent, so the server never holds a key this
 * computer has lost. An older server, or one that cannot be reached, is
 * tried again at the next start.
 */
export async function registerDeviceKey(
    connection: ServerConnection,
    transport: ServerTransport,
    save: (connection: ServerConnection) => void
): Promise<KeyRegistration> {
    let key = connection.deviceKey;
    if (!key) {
        key = createDeviceKey();
        save({ ...connection, deviceKey: key });
    }
    try {
        const res = await transport.request({
            method: 'POST',
            path: '/api/devices/key',
            headers: { 'content-type': 'application/json', [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) },
            body: JSON.stringify({ publicKey: devicePublicKey(key) })
        });
        if (res.status === 200) return 'registered';
        return res.status === 409 ? 'refused' : 'unavailable';
    } catch {
        return 'unavailable';
    }
}
