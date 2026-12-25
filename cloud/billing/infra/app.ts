import { App } from 'aws-cdk-lib';
import { addBilling } from './add.js';

// Billing on its own. Deploy Core and private backup first (cloud/app.ts does
// all three):
//   cdk deploy --all [-c stage=production]
//     [-c zoneName=example.in -c hostedZoneId=Z123]   for billing.<zone> instead of *.cloudfront.net
addBilling(new App());
