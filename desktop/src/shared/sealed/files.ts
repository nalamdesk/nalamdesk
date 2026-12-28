/**
 * Files the organisation's devices keep on the service and can take away
 * again, unlike saves, which it keeps for good. Each is sealed by a device.
 */
import { sha256Hex } from './bytes';

export const FILE_NAME_PATTERN = /^(index|[0-9a-f]{32})$/;
export const MAX_FILE_BYTES = 64 * 1024 * 1024;

export interface ListedFile {
    name: string;
    /** How long ago it was written, by the service's clock. */
    ageMs: number;
}

/** Which contents a change was worked out from, so that it never undoes another device's. */
export const versionOf = (contents: Uint8Array | null): Promise<string> =>
    contents ? sha256Hex(contents) : Promise.resolve('none');
