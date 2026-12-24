import { App } from 'aws-cdk-lib';
import { addBackup } from './backup/infra/add.js';
import { addBooking } from './booking/infra/lib/add.js';
import { addCore } from './core/lib/add.js';
import { parseStage } from './core/lib/contract.js';
import { addRelay } from './relay/infra/add.js';
import services from './services.json' with { type: 'json' };

// Everything NalamDesk Cloud runs on a stage, in one app: `cdk deploy --all`.
// services.json says what each stage runs; Core is always part of it. Hosted
// clinics (cloud/clinics) are a paid server each and stay a separate app.
const app = new App();
const stage = parseStage(app.node.tryGetContext('stage'));
const wanted: string[] = services[stage];
const unknown = wanted.filter((name) => !['relay', 'booking', 'backup'].includes(name));
if (unknown.length) throw new Error(`cloud/services.json: unknown service ${unknown.join(', ')}`);

const { edge, core } = addCore(app);
// The others read Core's names from Parameter Store, so they go after it.
if (wanted.includes('relay')) addRelay(app).addDependency(core);
if (wanted.includes('booking')) addBooking(app).addDependency(core);
if (wanted.includes('backup')) {
    const zoneId = app.node.tryGetContext('hostedZoneId') ? undefined : edge.zone.hostedZoneId;
    for (const stack of addBackup(app, zoneId)) stack.addDependency(core);
}
