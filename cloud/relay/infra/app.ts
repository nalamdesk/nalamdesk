import { App } from 'aws-cdk-lib';
import { addRelay } from './add.js';

// The relay on its own. Deploy cloud/core first (cloud/app.ts does both):
// cdk deploy -c zoneName=example.in [-c stage=production] [-c gatewayIssuer=...]
addRelay(new App());
