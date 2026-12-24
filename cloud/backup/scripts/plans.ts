/**
 * Staff commands for cloud plans (#403), run with AWS credentials. They give
 * or change a plan by hand, until payments (#404) do it:
 *
 *   npm run plans -- show relay <clinic-id>
 *   npm run plans -- set backup <backup-id> pro --by Asha
 *
 * Every change is written to the accounts table with who made it.
 */
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { PlanStore } from '@nalamdesk/cloud-shared';
import { coreParam, parseStage } from '../infra/contract.js';
import { planCommand } from './planCommands.js';

const args = process.argv.slice(2);
const at = args.indexOf('--stage');
const stage = parseStage(at >= 0 ? args.splice(at, 2)[1] : undefined);

async function main() {
    const ssm = new SSMClient({ region: 'ap-south-1' });
    const table = (await ssm.send(new GetParameterCommand({ Name: coreParam(stage, 'accounts-table-name') }))).Parameter!.Value!;
    console.log(await planCommand(args, new PlanStore(table)));
}

main().catch((error) => { console.error((error as Error).message); process.exit(1); });
