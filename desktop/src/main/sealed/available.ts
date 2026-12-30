import { existsSync } from 'node:fs';
import * as path from 'node:path';

export const SEALED_WEB_ROOT = path.join(__dirname, '../../sealed-web');

/** A build that can connect to a hosted organisation: a test build, or a source run that has built the pages. */
export function hostedAvailable(packaged: boolean, carried: boolean, webRoot = SEALED_WEB_ROOT): boolean {
    return (!packaged || carried) && existsSync(path.join(webRoot, 'app.html'));
}
