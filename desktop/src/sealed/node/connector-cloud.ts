/**
 * The clinic computer's cloud work: the same as a browser's, with a keychain
 * for its keys, files for other hospitals' records and its own way out to them.
 */
import * as path from 'node:path';
import { checkedPushUrl, pinnedPost } from '../../main/services/HipService';
import type { ConnectorOptions } from '../../shared/sealed/connector';
import { clinicCloud } from '../cloud/clinic-cloud';
import type { SealedDevice } from '../device/sealed-device';
import { outsideRecords } from './outside-records';
import { eitherKey } from '../cloud/shared-keys';

export { checkCloud } from '../cloud/clinic-cloud';

const PUSH_TIMEOUT_MS = 30000;

export const connectorCloud = (
    device: SealedDevice, { dir, keyStore, cloud, pollSeconds }: Pick<ConnectorOptions, 'dir' | 'keyStore' | 'cloud' | 'pollSeconds'>
) => clinicCloud(device, {
    role: 'clinic-computer', cloud, pollSeconds, doorbell: true,
    keyStore: eitherKey(keyStore),
    outside: outsideRecords(path.join(dir, 'outside'), keyStore),
    // Only to an HTTPS address whose host resolves to public ones.
    post: async (url, body) => pinnedPost(checkedPushUrl(url), body, PUSH_TIMEOUT_MS)
});
