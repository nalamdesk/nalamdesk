import { serve } from '@hono/node-server';
import { createEntitlements, planFloor, PlanStore } from '@nalamdesk/cloud-shared';
import { createBackupApp } from './app.js';
import { DynamoBackupStore } from './dynamo.js';
import { backupS3Client, S3BackupStorage } from './s3.js';

// Entry point for the Web Function, bundled to one CommonJS index.js by
// infra/bundle.ts.

function required(name: string): string {
    const value = process.env[name];
    if (!value) throw new Error(`Backup API: ${name} is not set.`);
    return value;
}

const app = createBackupApp({
    store: new DynamoBackupStore(required('BACKUP_TABLE')),
    storage: new S3BackupStorage(required('BACKUP_BUCKET'), backupS3Client(process.env['AWS_REGION'])),
    autoApprove: process.env['BACKUP_AUTO_APPROVE'] === 'true',
    plans: createEntitlements(new PlanStore(required('ACCOUNTS_TABLE')), planFloor(process.env['PLAN_DEFAULT']))
});

const endpoint = String(process.env['AWS_LAMBDA_HTTP_ENDPOINT'] || '').replace(/^[a-z]+:\/\//i, '').replace(/\/.*$/, '');
const match = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(endpoint);
const hostname = match ? match[1]!.replace(/^\[|\]$/g, '') : '127.0.0.1';
const port = match ? Number(match[2]) : Number(process.env['PORT']) || 8080;
serve({ fetch: app.fetch, hostname, port }, () => console.log(JSON.stringify({ msg: 'backup api listening', port })));
