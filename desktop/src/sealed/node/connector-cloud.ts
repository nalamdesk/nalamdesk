/**
 * The clinic computer's cloud work: the same as a browser's, with a keychain
 * for its keys, files for other hospitals' records and its own way out to them.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { checkedPushUrl, pinnedPost } from '../../main/services/HipService';
import type { ConnectorOptions } from '../../shared/sealed/connector';
import { clinicCloud } from '../cloud/clinic-cloud';
import type { SealedDevice } from '../device/sealed-device';
import { outsideRecords } from '../cloud/outside-records';
import { eitherKey } from '../cloud/shared-keys';
import { outsideFolder } from './outside-folder';

export { checkCloud } from '../cloud/clinic-cloud';

const PUSH_TIMEOUT_MS = 30000;

export const connectorCloud = (
    device: SealedDevice, { dir, keyStore, cloud, pollSeconds }: Pick<ConnectorOptions, 'dir' | 'keyStore' | 'cloud' | 'pollSeconds'>
) => clinicCloud(device, {
    role: 'clinic-computer', cloud, pollSeconds, doorbell: true,
    keyStore: eitherKey(keyStore),
    outside: outsideRecords({
        folder: outsideFolder(path.join(dir, 'outside')), epoch: () => device.epoch,
        seal: (plain) => keyStore.protect(plain),
        open: (sealed) => keyStore.unprotect(Buffer.from(sealed))
    }),
    // Another device does this now, or none does.
    replaced: () => fs.rm(path.join(dir, 'outside'), { recursive: true, force: true }),
    // Only to an HTTPS address whose host resolves to public ones.
    post: async (url, body) => pinnedPost(checkedPushUrl(url), body, PUSH_TIMEOUT_MS)
});
