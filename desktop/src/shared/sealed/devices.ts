/**
 * Which devices may save for a clinic. The list changes only through entries in
 * the clinic's history, each signed by a device already on it, so the service
 * and every device arrive at the same list from the same entries.
 */
import { fromBase64Url, SealedError } from './bytes';
import type { DeviceChange } from './envelope';

/**
 * Each device's public keys by id: Ed25519 to check what it signs, then X25519
 * to send it a new clinic key. A removed id is never used again.
 */
export interface Devices {
    current: Record<string, Uint8Array>;
    former: Record<string, Uint8Array>;
}

const has = (map: Record<string, Uint8Array>, id: string) => Object.prototype.hasOwnProperty.call(map, id);

/** Every removal brings a new clinic key, so the removed ids count the keys. */
export const epochOf = (devices: Devices) => Object.keys(devices.former).length;

/** The list after `change`, made by the device `by`. */
export function changeDevices(devices: Devices, change: DeviceChange, by: string): Devices {
    const current = { ...devices.current };
    const former = { ...devices.former };
    if (!has(current, by)) throw new SealedError(`Device ${by} is not approved`);
    if ('add' in change) {
        const [id, key] = change.add;
        if (has(current, id) || has(former, id)) throw new SealedError(`There has already been a device ${id}`);
        current[id] = fromBase64Url(key);
    } else {
        // So the last device can never go: nothing could add one after it.
        if (change.remove === by) throw new SealedError('A device cannot remove itself');
        if (!has(current, change.remove)) throw new SealedError(`There is no device ${change.remove}`);
        former[change.remove] = current[change.remove];
        delete current[change.remove];
    }
    return { current, former };
}
