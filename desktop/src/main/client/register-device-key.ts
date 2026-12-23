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
 * tried again at the next start. The answer also says how to reach the server
 * from outside, which only the clinic's network may tell.
 */
export async function registerDeviceKey(
    connection: ServerConnection,
    transport: ServerTransport,
    save: (connection: ServerConnection) => void
): Promise<KeyRegistration> {
    let key = connection.deviceKey;
    if (!key) {
        key = createDeviceKey();
        connection = { ...connection, deviceKey: key };
        save(connection);
    }
    try {
        const res = await transport.request({
            method: 'POST',
            path: '/api/devices/key',
            headers: { 'content-type': 'application/json', [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) },
            body: JSON.stringify({ publicKey: devicePublicKey(key) })
        });
        if (res.status === 200) {
            saveRemote(connection, res.body, save);
            return 'registered';
        }
        return res.status === 409 ? 'refused' : 'unavailable';
    } catch {
        return 'unavailable';
    }
}

function saveRemote(connection: ServerConnection, body: string, save: (connection: ServerConnection) => void): void {
    let remote: any;
    try {
        remote = JSON.parse(body)?.remote;
    } catch {
        return;
    }
    // An older server says nothing, which changes nothing.
    if (remote === undefined) return;
    const relay = typeof remote?.host === 'string' && /^[0-9a-f]{64}$/.test(remote.serverKey)
        ? { host: remote.host, serverKey: remote.serverKey as string } : undefined;
    if (relay?.host === connection.relay?.host && relay?.serverKey === connection.relay?.serverKey) return;
    save({ ...connection, relay });
}
