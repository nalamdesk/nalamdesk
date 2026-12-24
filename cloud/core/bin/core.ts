import { App } from 'aws-cdk-lib';
import { addCore } from '../lib/add.js';

// Core on its own. cloud/app.ts deploys it with everything else:
// cdk deploy --all -c zoneName=example.in -c budgetEmail=ops@example.in [-c stage=production] [-c hostedZoneId=Z123] [-c opsDomainPrefix=...]
addCore(new App());
