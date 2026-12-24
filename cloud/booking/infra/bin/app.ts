import * as cdk from 'aws-cdk-lib';
import { addBooking } from '../lib/add.js';

// NalamBook on its own. Deploy cloud/core first (it owns the zone, certificate
// and code bucket); cloud/app.ts does both. From scripts/deploy.sh, or by hand
// after building the site:
//   cdk deploy -c zoneName=example.in [-c stage=production] [-c siteDir=../web/dist]
// Add -c onFlatRatePlan=false only for the first deploy of a distribution not
// yet on CloudFront's Free plan (no web ACL parameter exists yet).
addBooking(new cdk.App());
