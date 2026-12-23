/**
 * Staff commands for the private backup, run with AWS credentials:
 *
 *   npm run clinics -- list [--stage sandbox]
 *   npm run clinics -- approve <backup-id> [--stage sandbox]
 *   npm run clinics -- revoke <backup-id>      stops uploads and downloads
 *   npm run clinics -- delete <backup-id> --yes removes every stored copy (a clinic's request)
 *
 * Approve only after confirming, on the phone number given, that the clinic asked.
 */
import { DeleteObjectsCommand, ListObjectVersionsCommand } from '@aws-sdk/client-s3';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { backupParam, parseStage } from '../infra/contract.js';
import { DynamoBackupStore } from '../src/dynamo.js';
import { BACKUP_LIMITS } from '../src/limits.js';
import { objectKey } from '../src/protocol.js';
import { backupS3Client } from '../src/s3.js';

const args = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const [command, id] = args;
const stage = parseStage(flag('stage'));
const region = 'ap-south-1';
const ssm = new SSMClient({ region });
const parameter = async (name: Parameters<typeof backupParam>[1]) =>
    (await ssm.send(new GetParameterCommand({ Name: backupParam(stage, name) }))).Parameter!.Value!;

async function main() {
    const store = new DynamoBackupStore(await parameter('table-name'));
    // A lapsed request's keys may already be gone, so it cannot be approved.
    const isLapsed = (c: { status: string; createdAt: number }) =>
        c.status === 'pending' && Date.now() - c.createdAt > BACKUP_LIMITS.pendingDays * 24 * 60 * 60 * 1000;
    if (command === 'list') {
        const clinics = (await store.listClinics()).sort((a, b) => a.createdAt - b.createdAt);
        if (!clinics.length) console.log('No clinics have asked for backup yet.');
        const time = (ms?: number) => (ms ? new Date(ms).toISOString().slice(0, 16).replace('T', ' ') : '-');
        for (const c of clinics) {
            console.log([(isLapsed(c) ? 'lapsed' : c.status).padEnd(7), c.backupId, time(c.createdAt), `last upload ${time(c.lastUploadAt)}`,
                c.lastUploadBytes ? `${Math.round(c.lastUploadBytes / 1e6)} MB` : '', c.clinicName, c.phone].filter(Boolean).join('  '));
        }
        return;
    }
    if (!id || !/^[0-9a-f]{32}$/.test(id) || !['approve', 'revoke', 'delete'].includes(command ?? '')) {
        throw new Error('Usage: npm run clinics -- list | approve <id> | revoke <id> | delete <id> --yes [--stage sandbox|production]');
    }
    const clinic = await store.getClinic(id);
    if (!clinic) throw new Error(`No clinic has the backup ID ${id}.`);
    if (command === 'approve' && isLapsed(clinic)) {
        throw new Error(`The request from ${clinic.clinicName} lapsed. Ask the clinic to turn cloud backup off and on again.`);
    }
    if (command === 'approve' || command === 'revoke') {
        await store.setStatus(id, command === 'approve' ? 'active' : 'revoked', Date.now());
        console.log(`${command === 'approve' ? 'Approved' : 'Revoked'} ${clinic.clinicName} (${clinic.phone}).`);
        return;
    }
    if (!args.includes('--yes')) throw new Error(`This permanently deletes every copy of ${clinic.clinicName}. Run it again with --yes.`);
    await store.setStatus(id, 'revoked', Date.now());
    const s3 = backupS3Client(region);
    const bucket = await parameter('bucket-name');
    let deleted = 0;
    for (;;) {
        const page = await s3.send(new ListObjectVersionsCommand({ Bucket: bucket, Prefix: objectKey(id) }));
        const objects = [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])].map((v) => ({ Key: v.Key!, VersionId: v.VersionId! }));
        if (!objects.length) break;
        await s3.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: objects } }));
        deleted += objects.length;
    }
    console.log(`Deleted ${deleted} stored copies of ${clinic.clinicName}.`);
}

main().catch((error) => { console.error((error as Error).message); process.exit(1); });
