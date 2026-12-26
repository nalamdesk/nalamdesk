// Operator CLI for hosted clinics (docs/architecture/clinic-hosting.md).
// Runs nalamdesk-host on a clinic host through Session Manager, so no SSH key
// or open port exists; CloudTrail records who ran what, with the reason.
//
//   npm run clinic -- add        --stage sandbox --clinic sunrise --name "Sunrise Clinic" [--host a]
//   npm run clinic -- handoff    --stage sandbox --clinic sunrise [--delete]
//   npm run clinic -- join-code  --stage sandbox --clinic sunrise --reason "Ticket 42" [--computer "Front desk"] [--minutes 60]
//   npm run clinic -- devices    --stage sandbox --clinic sunrise --reason "Ticket 42" list | revoke <id>
//   npm run clinic -- list       --stage sandbox
//   npm run clinic -- signups    --stage sandbox list | approve <request> | reject <request>
//   npm run clinic -- upgrade    --stage sandbox --clinic sunrise --version v0.0.16 --reason "Ticket 42"
//   npm run clinic -- go-back    --stage sandbox --clinic sunrise --reason "Ticket 42" [--lose-changes]
//   npm run clinic -- sealed-invite --stage sandbox --reason "Trial" [--cancel <invitation>]
//   npm run clinic -- sealed-delete --stage sandbox --clinic <number> --reason "Asked to leave"   # for good
//   npm run clinic -- update-host --stage sandbox
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { ChangeResourceRecordSetsCommand, Route53Client } from '@aws-sdk/client-route-53';
import { DeleteParameterCommand, GetCommandInvocationCommand, GetParameterCommand, SendCommandCommand, SSMClient } from '@aws-sdk/client-ssm';
import { clinicParameters, coreParam, parseStage, stackName, type Stage } from '../infra/contract.js';
import { buildHostCommand, parseCli, type CliRequest } from './commands.js';

const REGION = 'ap-south-1';

interface HostInfo { instanceId: string; publicIp: string; clinicDomain: string; bucket: string }

async function hostInfo(stage: Stage, host: string): Promise<HostInfo> {
    const cfn = new CloudFormationClient({ region: REGION });
    const out = await cfn.send(new DescribeStacksCommand({ StackName: stackName(stage, host) }));
    const outputs = Object.fromEntries((out.Stacks?.[0]?.Outputs ?? []).map((o) => [o.OutputKey, o.OutputValue]));
    const need = (key: string) => {
        const value = outputs[key];
        if (!value) throw new Error(`Stack ${stackName(stage, host)} has no ${key} output. Deploy it first.`);
        return value;
    };
    return { instanceId: need('InstanceId'), publicIp: need('PublicIp'), clinicDomain: need('ClinicDomain'), bucket: need('BackupBucket') };
}

async function runOnHost(info: HostInfo, script: string, comment: string): Promise<string> {
    const ssm = new SSMClient({ region: REGION });
    const sent = await ssm.send(new SendCommandCommand({
        InstanceIds: [info.instanceId],
        DocumentName: 'AWS-RunShellScript',
        Comment: comment.slice(0, 100),
        Parameters: { commands: [script], executionTimeout: ['900'] }
    }));
    const commandId = sent.Command?.CommandId;
    if (!commandId) throw new Error('Session Manager did not accept the command.');
    for (let i = 0; i < 300; i++) {
        await new Promise((resolve) => setTimeout(resolve, 3000));
        try {
            const result = await ssm.send(new GetCommandInvocationCommand({ CommandId: commandId, InstanceId: info.instanceId }));
            if (result.Status === 'Pending' || result.Status === 'InProgress' || result.Status === 'Delayed') continue;
            if (result.Status !== 'Success') {
                throw new Error(`${result.Status}: ${result.StandardErrorContent || result.StandardOutputContent || 'no output'}`);
            }
            return result.StandardOutputContent ?? '';
        } catch (error: any) {
            if (error?.name === 'InvocationDoesNotExist') continue;
            throw error;
        }
    }
    throw new Error(`Gave up waiting for command ${commandId}.`);
}

async function pointClinicAt(stage: Stage, name: string, ip: string): Promise<void> {
    const ssm = new SSMClient({ region: REGION });
    const zone = await ssm.send(new GetParameterCommand({ Name: coreParam(stage, 'hosted-zone-id') }));
    await new Route53Client({ region: REGION }).send(new ChangeResourceRecordSetsCommand({
        HostedZoneId: zone.Parameter?.Value,
        ChangeBatch: { Changes: [{ Action: 'UPSERT', ResourceRecordSet: { Name: name, Type: 'A', TTL: 300, ResourceRecords: [{ Value: ip }] } }] }
    }));
}

async function main(request: CliRequest): Promise<void> {
    const stage = parseStage(request.stage);
    if (request.command === 'handoff') {
        const ssm = new SSMClient({ region: REGION });
        const name = `${clinicParameters(stage)}/${request.clinic}/handoff`;
        const got = await ssm.send(new GetParameterCommand({ Name: name, WithDecryption: true }));
        process.stdout.write(`${got.Parameter?.Value ?? ''}\n`);
        if (request.delete) {
            await ssm.send(new DeleteParameterCommand({ Name: name }));
            process.stderr.write(`Deleted ${name}.\n`);
        } else {
            process.stderr.write(`Send this to the clinic's registered contact, then run again with --delete.\n`);
        }
        return;
    }
    const info = await hostInfo(stage, request.host);
    if (request.command === 'add' && request.host !== 'a') {
        // Clinics on the first host use its wildcard record; others need their own.
        await pointClinicAt(stage, `${request.clinic}.${info.clinicDomain}`, info.publicIp);
    }
    const { script, comment } = buildHostCommand(request, info.bucket);
    process.stdout.write(await runOnHost(info, script, comment));
}

main(parseCli(process.argv.slice(2))).catch((error: Error) => {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
});
