import { App } from 'aws-cdk-lib';
import { addBackup } from './add.js';

// Private backup on its own. Deploy cloud/core first (cloud/app.ts does both):
//   cdk deploy --all [-c stage=production] [-c autoApprove=true]
//     [-c zoneName=example.in -c hostedZoneId=Z123]   for backup.<zone> instead of *.cloudfront.net
addBackup(new App());
