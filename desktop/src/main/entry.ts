// App entry (#194): a computer joined to a NalamDesk Server starts in client
// mode, with no local vault or services; every other install starts the
// single-PC app as before.

import { app } from 'electron';
import { configureUserDataPath } from './client/electron-env';
import { hasServerConnection } from './client/connection-store';
import { sealedService } from './sealed/shell';
import { buildIdentityPath, readBuildIdentityFile } from './appVersionInfo';
import { sealedInThisBuild } from '../shared/features';

const userData = configureUserDataPath();
// Sealed records are still being built: off unless asked for, and never in a public release.
const sealed = sealedService(process.env, app.isPackaged,
    sealedInThisBuild(readBuildIdentityFile(buildIdentityPath(app.getAppPath()))));

if (sealed) {
    (require('./sealed/main') as typeof import('./sealed/main')).startSealed(sealed);
} else if (hasServerConnection(userData)) {
    require('./client/clientMain');
} else {
    require('./main');
}
