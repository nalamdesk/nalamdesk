// App entry (#194): a computer joined to a NalamDesk Server starts in client
// mode, with no local vault or services; every other install starts the
// single-PC app as before.

import { app } from 'electron';
import { configureUserDataPath } from './client/electron-env';
import { hasServerConnection } from './client/connection-store';
import { sealedService } from './sealed/shell';
import { readChoice } from './sealed/choice';
import { hostedAvailable } from './sealed/available';
import { buildIdentityPath, readBuildIdentityFile } from './appVersionInfo';
import { sealedInThisBuild } from '../shared/features';

const userData = configureUserDataPath();
// Sealed records are still being built: off unless asked for, and never in a public release.
const carried = sealedInThisBuild(readBuildIdentityFile(buildIdentityPath(app.getAppPath())));
const fromSwitch = sealedService(process.env, app.isPackaged, carried);
// Or connected from the first screen, which only a build with the hosted screens offers.
const chosen = !fromSwitch && hostedAvailable(app.isPackaged, carried) ? readChoice(userData) : null;
const sealed = fromSwitch ?? chosen;

if (sealed) {
    (require('./sealed/main') as typeof import('./sealed/main')).startSealed(sealed, chosen !== null);
} else if (hasServerConnection(userData)) {
    require('./client/clientMain');
} else {
    require('./main');
}
